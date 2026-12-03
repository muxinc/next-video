import assert from 'node:assert';
import { afterEach, describe, mock, test } from 'node:test';
import { setVideoConfig } from '../src/config.js';
import handler, { GET, POST } from '../src/request-handler.js';
import type { NextApiRequest, NextApiResponse } from 'next';
import type { Asset } from '../src/assets.js';
import type { RemoteSourcesConfig, VideoConfig } from '../src/config.js';

const remoteUrl = 'https://example.com/video.mp4';

function configure(remoteSources?: RemoteSourcesConfig, provider?: VideoConfig['provider']) {
  const assets = new Map<string, Asset>();
  setVideoConfig({
    folder: 'videos',
    provider,
    remoteSources,
    loadAsset: async (assetPath) => {
      const asset = assets.get(assetPath);
      if (!asset) throw new Error('not found');
      return asset;
    },
    saveAsset: async (assetPath, asset) => void assets.set(assetPath, asset),
    updateAsset: async (assetPath, asset) => void assets.set(assetPath, asset),
  });
  return assets;
}

function postRequest(url: string, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/video', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ url }),
  });
}

function pagesResponse() {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(data: unknown) {
      res.body = data;
    },
  };
  return res;
}

describe('remoteSources.authorize', () => {
  const nodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = nodeEnv;
    setVideoConfig({});
    mock.restoreAll();
  });

  test('rejects a POST when authorize returns false', async () => {
    const calls: [Request, string][] = [];
    const assets = configure({
      authorize: (request, url) => {
        calls.push([request, url]);
        return false;
      },
    });

    const response = await POST(postRequest(remoteUrl, { authorization: 'Bearer nope' }));

    assert.strictEqual(response.status, 403);
    assert.deepStrictEqual(await response.json(), { error: 'not authorized' });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0][0].headers.get('authorization'), 'Bearer nope');
    assert.strictEqual(calls[0][1], remoteUrl);
    assert.strictEqual(assets.size, 0);
  });

  test('rejects a POST when authorize returns a truthy value other than true', async () => {
    const assets = configure({
      // e.g. a callback that returns the header instead of comparing it
      authorize: ((request: Request) => request.headers.get('authorization')) as unknown as () => boolean,
    });

    const response = await POST(postRequest(remoteUrl, { authorization: 'anything' }));

    assert.strictEqual(response.status, 403);
    assert.strictEqual(assets.size, 0);
  });

  test('does not import when authorize throws', async () => {
    const assets = configure({
      authorize: () => {
        throw new Error('session store unavailable');
      },
    });

    await assert.rejects(POST(postRequest(remoteUrl)), /session store unavailable/);
    assert.strictEqual(assets.size, 0);
  });

  test('continues a POST when authorize resolves true', async () => {
    configure({ authorize: async () => true });

    // A local path outside the video folder gets past authorize and stops at the path check.
    const response = await POST(postRequest('../package.json'));

    assert.strictEqual(response.status, 404);
  });

  test('POST works as before without authorize', async () => {
    configure();

    const response = await POST(postRequest('../package.json'));

    assert.strictEqual(response.status, 404);
  });

  test('gives authorize a Fetch Request for Pages Router requests', async () => {
    let received: Request | undefined;
    const assets = configure({
      authorize: (request) => {
        received = request;
        return false;
      },
    });

    const req = {
      method: 'POST',
      url: '/api/video',
      headers: { host: 'app.example.com', cookie: 'session=abc', 'x-multi': ['a', 'b'] },
      body: { url: remoteUrl },
      query: {},
    } as unknown as NextApiRequest;
    const res = pagesResponse();

    await handler(req, res as unknown as NextApiResponse);

    assert.strictEqual(res.statusCode, 403);
    assert.ok(received instanceof Request);
    assert.strictEqual(received.url, 'http://app.example.com/api/video');
    assert.strictEqual(received.method, 'POST');
    assert.strictEqual(received.headers.get('cookie'), 'session=abc');
    assert.strictEqual(received.headers.get('x-multi'), 'a, b');
    assert.strictEqual(assets.size, 0);
  });

  test('continues a Pages Router POST when authorize returns true', async () => {
    configure({ authorize: () => true });

    const req = {
      method: 'POST',
      url: '/api/video',
      headers: { host: 'app.example.com' },
      body: { url: '../package.json' },
      query: {},
    } as unknown as NextApiRequest;
    const res = pagesResponse();

    await handler(req, res as unknown as NextApiResponse);

    // Past authorize, a local path outside the video folder stops at the path check.
    assert.strictEqual(res.statusCode, 404);
  });

  test('logs the error and responds 500 when a POST import fails', async () => {
    setVideoConfig({
      folder: 'videos',
      loadAsset: async () => {
        throw new Error('not found');
      },
      saveAsset: async () => {
        throw new Error('storage unavailable');
      },
      updateAsset: async () => {},
    });
    const errors = mock.method(console, 'error', () => {});
    mock.method(console, 'log', () => {});

    const response = await POST(postRequest(remoteUrl));

    assert.strictEqual(response.status, 500);
    assert.deepStrictEqual(await response.json(), { error: 'could not create asset' });
    const output = errors.mock.calls.map((call) => call.arguments.map(String).join(' ')).join('\n');
    assert.match(output, /Error importing the requested file/);
    assert.match(output, /storage unavailable/);
  });

  test('does not call authorize for GET imports in development', async () => {
    process.env.NODE_ENV = 'development';
    let called = false;
    const assets = configure(
      {
        authorize: () => {
          called = true;
          return false;
        },
      },
      'vercel-blob'
    );

    // A loopback source is blocked before any network request, so the import ends right away.
    const blockedUrl = 'http://127.0.0.1:8080/video.mp4';
    const response = await GET(new Request(`http://localhost/api/video?url=${encodeURIComponent(blockedUrl)}`));

    assert.strictEqual(response.status, 200);
    assert.strictEqual(called, false);
    assert.strictEqual([...assets.values()][0]?.status, 'error');
  });

  test('does not call authorize for GET requests that only read', async () => {
    process.env.NODE_ENV = 'production';
    let called = false;
    configure({
      authorize: () => {
        called = true;
        return false;
      },
    });

    const response = await GET(new Request(`http://localhost/api/video?url=${encodeURIComponent(remoteUrl)}`));

    assert.strictEqual(response.status, 404);
    assert.strictEqual(called, false);
  });
});
