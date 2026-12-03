import assert from 'node:assert';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, describe, mock, test } from 'node:test';
import { setVideoConfig } from '../../src/config.js';
import { createAsset, getAsset } from '../../src/assets.js';
import { fetchRequestedFile } from '../../src/utils/provider.js';
import type { Asset } from '../../src/assets.js';
import type { RemoteSourcesConfig } from '../../src/config.js';

describe('fetchRequestedFile', () => {
  const body = 'fake video bytes';
  const assets = new Map<string, Asset>();
  let server: http.Server;
  let origin: string;
  let hits = 0;

  before(async () => {
    server = http.createServer((req, res) => {
      hits++;
      if (req.url?.startsWith('/chunked')) {
        res.writeHead(200, { 'content-type': 'video/mp4' });
        res.write(body);
        res.end(body);
        return;
      }
      if (req.url?.startsWith('/gzip')) {
        const gzipped = gzipSync(body.repeat(100));
        res.writeHead(200, { 'content-type': 'video/mp4', 'content-encoding': 'gzip', 'content-length': gzipped.length });
        res.end(gzipped);
        return;
      }
      const contentType = req.url?.startsWith('/text') ? 'text/plain' : 'video/mp4; codecs="avc1"';
      res.writeHead(200, { 'content-type': contentType, 'content-length': Buffer.byteLength(body) });
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    assets.clear();
    setVideoConfig({});
    mock.restoreAll();
  });

  after(() => {
    server.closeAllConnections();
    server.close();
  });

  async function setup(url: string, remoteSources?: RemoteSourcesConfig) {
    setVideoConfig({
      folder: 'videos',
      remoteSources,
      loadAsset: async (assetPath) => assets.get(assetPath),
      saveAsset: async (assetPath, asset) => void assets.set(assetPath, asset),
      updateAsset: async (assetPath, asset) => void assets.set(assetPath, asset),
    });
    await createAsset(url);
  }

  async function read(stream: ReadableStream<Uint8Array> | import('node:stream/web').ReadableStream<Uint8Array>) {
    return new Response(stream as ReadableStream).text();
  }

  test('rejects private addresses by default and marks the asset as errored', async () => {
    const url = `${origin}/video.mp4`;
    await setup(url);
    const before = hits;

    assert.strictEqual(await fetchRequestedFile(url), undefined);
    assert.strictEqual(hits, before);
    assert.strictEqual((await getAsset(url))?.status, 'error');
  });

  test('downloads from hosts in allowPrivateHosts', async () => {
    const url = `${origin}/video.mp4`;
    await setup(url, { allowPrivateHosts: ['127.0.0.1'] });

    const source = await fetchRequestedFile(url);
    assert.strictEqual(source?.size, Buffer.byteLength(body));
    assert.strictEqual(await read(source!.stream), body);
    assert.strictEqual((await getAsset(url))?.status, 'pending');
  });

  test('rejects content types not in allowedContentTypes', async () => {
    const url = `${origin}/text.mp4`;
    await setup(url, { allowPrivateHosts: ['127.0.0.1'], allowedContentTypes: ['video/*'] });

    assert.strictEqual(await fetchRequestedFile(url), undefined);
    assert.strictEqual((await getAsset(url))?.status, 'error');
  });

  test('accepts content types matching allowedContentTypes', async () => {
    const url = `${origin}/video.mp4`;
    await setup(url, { allowPrivateHosts: ['127.0.0.1'], allowedContentTypes: ['video/*'] });

    const source = await fetchRequestedFile(url);
    assert.strictEqual(await read(source!.stream), body);
  });

  test('rejects sources whose Content-Length is over maxSize', async () => {
    const url = `${origin}/video.mp4`;
    await setup(url, { allowPrivateHosts: ['127.0.0.1'], maxSize: 4 });

    assert.strictEqual(await fetchRequestedFile(url), undefined);
    assert.strictEqual((await getAsset(url))?.status, 'error');
  });

  test('rejects sources without Content-Length when maxSize is set', async () => {
    const url = `${origin}/chunked.mp4`;
    await setup(url, { allowPrivateHosts: ['127.0.0.1'], maxSize: 1024 });

    assert.strictEqual(await fetchRequestedFile(url), undefined);
    assert.strictEqual((await getAsset(url))?.status, 'error');
  });

  test('rejects compressed sources when maxSize is set', async () => {
    const url = `${origin}/gzip.mp4`;
    await setup(url, { allowPrivateHosts: ['127.0.0.1'], maxSize: 1024 * 1024 });

    assert.strictEqual(await fetchRequestedFile(url), undefined);
    assert.strictEqual((await getAsset(url))?.status, 'error');
  });

  test('passes sources without Content-Length through when maxSize is not set', async () => {
    const url = `${origin}/chunked.mp4`;
    await setup(url, { allowPrivateHosts: ['127.0.0.1'] });

    const source = await fetchRequestedFile(url);
    assert.strictEqual(await read(source!.stream), body + body);
  });

  test('allows sources up to maxSize', async () => {
    const url = `${origin}/video.mp4`;
    await setup(url, { allowPrivateHosts: ['127.0.0.1'], maxSize: Buffer.byteLength(body) });

    const source = await fetchRequestedFile(url);
    assert.strictEqual(await read(source!.stream), body);
  });

  test('logs why a source was rejected and how to allow its host', async () => {
    const url = `${origin}/video.mp4`;
    await setup(url);
    const errors = mock.method(console, 'error', () => {});
    mock.method(console, 'log', () => {});

    await fetchRequestedFile(url);

    const output = errors.mock.calls.map((call) => call.arguments.join(' ')).join('\n');
    assert.match(output, /127\.0\.0\.1 is not a public address/);
    assert.match(output, /add "127\.0\.0\.1" to `remoteSources\.allowPrivateHosts`/);
  });

  test('matches content types without their parameters or case', async () => {
    // Served as `video/mp4; codecs="avc1"`.
    const url = `${origin}/video.mp4`;
    await setup(url, { allowPrivateHosts: ['127.0.0.1'], allowedContentTypes: ['VIDEO/MP4'] });

    const source = await fetchRequestedFile(url);
    assert.strictEqual(await read(source!.stream), body);
  });

  test('rejects content types that only match another type', async () => {
    const url = `${origin}/video.mp4`;
    await setup(url, { allowPrivateHosts: ['127.0.0.1'], allowedContentTypes: ['video/webm', 'audio/*'] });

    assert.strictEqual(await fetchRequestedFile(url), undefined);
    assert.strictEqual((await getAsset(url))?.status, 'error');
  });

  test('throws errors other than a blocked address', async () => {
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const { port } = closed.address() as AddressInfo;
    await new Promise((resolve) => closed.close(resolve));

    const url = `http://127.0.0.1:${port}/video.mp4`;
    await setup(url, { allowPrivateHosts: ['127.0.0.1'] });

    await assert.rejects(fetchRequestedFile(url), /fetch failed/);
  });
});
