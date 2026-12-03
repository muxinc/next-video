import assert from 'node:assert';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { describe, it, before, after, mock } from 'node:test';

import Mux from '@mux/ts';

import { createAsset, getAsset } from '../../../src/assets.js';
import { uploadLocalFile } from '../../../src/providers/mux/provider.js';
import log from '../../../src/utils/logger.js';

describe('mux provider local uploads', () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(req.url === '/forbidden' ? 403 : 200);
      res.end();
    });
  });
  const cwd = process.cwd();
  let dir: string;
  let uploadPath: string;
  let upload: Record<string, any>;

  const wrap = (data: any) => ({
    _thenUnwrap(transform: any) {
      return transform(this);
    },
    data,
  });

  before(async () => {
    process.chdir('tests');
    process.env.MUX_TOKEN_ID = 'fake-token-id';
    process.env.MUX_TOKEN_SECRET = 'fake-token-secret';
    for (const method of ['info', 'success', 'error', 'space'] as const) {
      mock.method(log, method, () => {});
    }

    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as { port: number };

    mock.method(Mux.prototype, 'post', () =>
      wrap({ id: 'fake-upload', url: `http://localhost:${port}${uploadPath}` })
    );
    mock.method(Mux.prototype, 'get', () => wrap(upload));

    dir = await fs.mkdtemp('tmp-videos-');
  });

  after(async () => {
    server.close();
    mock.restoreAll();
    await fs.rm(dir, { recursive: true, force: true });
    process.chdir(cwd);
  });

  async function createFakeAsset(name: string) {
    const filePath = path.join(dir, name);
    await fs.writeFile(filePath, 'fake video data');
    return (await createAsset(filePath))!;
  }

  it('stops when the upload URL rejects the file', { timeout: 5000 }, async () => {
    uploadPath = '/forbidden';
    // A rejected PUT never gets an asset on Mux's side.
    upload = { id: 'fake-upload', status: 'errored' };
    const asset = await createFakeAsset('rejected.mp4');

    const result = await uploadLocalFile(asset);

    assert.strictEqual(result, undefined);
    assert.strictEqual((await getAsset(asset.originalFilePath))?.status, 'uploading');
  });

  for (const status of ['errored', 'cancelled', 'timed_out']) {
    it(`marks the asset as errored when the upload is ${status}`, { timeout: 5000 }, async () => {
      uploadPath = '/ok';
      upload = { id: 'fake-upload', status, error: { type: 'fake_type', message: 'fake message' } };
      const asset = await createFakeAsset(`${status}.mp4`);

      await uploadLocalFile(asset);

      const saved = await getAsset(asset.originalFilePath);
      assert.strictEqual(saved?.status, 'error');
      assert.deepStrictEqual(saved?.error, upload.error);
    });
  }
});
