import assert from 'node:assert';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, describe, test } from 'node:test';
import { setVideoConfig } from '../../src/config.js';
import { createAsset, getAsset } from '../../src/assets.js';
import * as amazonS3 from '../../src/providers/amazon-s3/provider.js';
import * as backblaze from '../../src/providers/backblaze/provider.js';
import * as cloudflareR2 from '../../src/providers/cloudflare-r2/provider.js';
import * as vercelBlob from '../../src/providers/vercel-blob/provider.js';
import type { Asset } from '../../src/assets.js';
import type { ProviderConfig, RemoteSourcesConfig } from '../../src/config.js';

// The providers that download remote sources themselves have to go through the
// remote source checks before anything reaches the storage.
describe('remote sources in the providers that upload them', () => {
  const body = 'fake video bytes';
  const assets = new Map<string, Asset>();
  const uploads: { method?: string; url?: string; body: string }[] = [];
  const env = {
    VERCEL_BLOB_API_URL: process.env.VERCEL_BLOB_API_URL,
    BLOB_READ_WRITE_TOKEN: process.env.BLOB_READ_WRITE_TOKEN,
  };

  let source: http.Server;
  let sourceOrigin: string;
  let sourceHits = 0;
  let storage: http.Server;
  let storageOrigin: string;

  async function listen(server: http.Server) {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  before(async () => {
    source = http.createServer((req, res) => {
      sourceHits++;
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    });

    // Stands in for the S3 API (S3, R2 and Backblaze) and the Vercel Blob API.
    storage = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      uploads.push({ method: req.method, url: req.url, body: Buffer.concat(chunks).toString() });

      if (req.url?.startsWith('/blob-api/')) {
        const pathname = new URL(req.url, storageOrigin).searchParams.get('pathname');
        const url = `https://store.public.blob.vercel-storage.com/${pathname}`;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ url, downloadUrl: `${url}?download=1`, pathname, contentType: 'video/mp4' }));
        return;
      }

      res.writeHead(200, { etag: '"etag"' });
      res.end();
    });

    sourceOrigin = await listen(source);
    storageOrigin = await listen(storage);

    process.env.VERCEL_BLOB_API_URL = `${storageOrigin}/blob-api`;
    process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_teststore_secret';
  });

  afterEach(() => {
    assets.clear();
    setVideoConfig({});
  });

  after(() => {
    for (const [name, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const server of [source, storage]) {
      server.closeAllConnections();
      server.close();
    }
  });

  const providers = {
    'amazon-s3': {
      uploadRequestedFile: amazonS3.uploadRequestedFile,
      config: () => ({
        endpoint: storageOrigin,
        bucket: 'test-bucket',
        region: 'us-east-1',
        accessKeyId: 'test',
        secretAccessKey: 'test',
      }),
    },
    'cloudflare-r2': {
      uploadRequestedFile: cloudflareR2.uploadRequestedFile,
      config: () => ({
        endpoint: storageOrigin,
        bucket: 'test-bucket',
        bucketUrlPublic: 'https://pub.example.com',
        accessKeyId: 'test',
        secretAccessKey: 'test',
      }),
    },
    backblaze: {
      uploadRequestedFile: backblaze.uploadRequestedFile,
      // The provider reads the region from the end of the endpoint.
      config: () => ({
        endpoint: `${storageOrigin}/.us-west-004.backblazeb2.com`,
        bucket: 'test-bucket',
        accessKeyId: 'test',
        secretAccessKey: 'test',
      }),
    },
    'vercel-blob': {
      uploadRequestedFile: vercelBlob.uploadRequestedFile,
      config: () => ({}),
    },
  } as const;

  async function setup(provider: keyof typeof providers, url: string, remoteSources?: RemoteSourcesConfig) {
    setVideoConfig({
      folder: 'videos',
      provider,
      providerConfig: { [provider]: providers[provider].config() } as ProviderConfig,
      remoteSources,
      loadAsset: async (assetPath) => assets.get(assetPath),
      saveAsset: async (assetPath, asset) => void assets.set(assetPath, asset),
      updateAsset: async (assetPath, asset) => void assets.set(assetPath, asset),
    });
    return (await createAsset(url))!;
  }

  for (const provider of Object.keys(providers) as (keyof typeof providers)[]) {
    test(`${provider}: rejects a private source without downloading or uploading it`, async () => {
      const url = `${sourceOrigin}/${provider}/blocked.mp4`;
      const asset = await setup(provider, url);
      const hitsBefore = sourceHits;
      const uploadsBefore = uploads.length;

      await providers[provider].uploadRequestedFile(asset);

      assert.strictEqual(sourceHits, hitsBefore);
      assert.strictEqual(uploads.length, uploadsBefore);
      assert.strictEqual((await getAsset(url))?.status, 'error');
    });

    test(`${provider}: uploads a source from a host in allowPrivateHosts`, async () => {
      const url = `${sourceOrigin}/${provider}/video.mp4`;
      const asset = await setup(provider, url, { allowPrivateHosts: ['127.0.0.1'] });
      const uploadsBefore = uploads.length;

      await providers[provider].uploadRequestedFile(asset);

      assert.strictEqual(uploads.length, uploadsBefore + 1);
      const upload = uploads.at(-1)!;
      assert.strictEqual(upload.method, 'PUT');
      assert.match(upload.url!, /video\.mp4/);
      assert.ok(upload.body.includes(body), `the upload body has the source: ${upload.body}`);
      assert.strictEqual((await getAsset(url))?.status, 'ready');
    });

    test(`${provider}: rejects a source over maxSize before uploading it`, async () => {
      const url = `${sourceOrigin}/${provider}/large.mp4`;
      const asset = await setup(provider, url, { allowPrivateHosts: ['127.0.0.1'], maxSize: 4 });
      const uploadsBefore = uploads.length;

      await providers[provider].uploadRequestedFile(asset);

      assert.strictEqual(uploads.length, uploadsBefore);
      assert.strictEqual((await getAsset(url))?.status, 'error');
    });
  }
});
