import assert from 'node:assert';
import { describe, it, before, after } from 'node:test';
import { getVideoConfig, setVideoConfig } from '../src/config.js';

describe('config', () => {
  before(() => {
    process.chdir('tests');
  });

  after(() => {
    process.chdir('../');
  });

  it('getVideoConfig', async () => {
    // Test that the default config is returned if no next.config.js file is found.
    const videoConfig = await getVideoConfig();
    assert.equal(videoConfig.folder, 'videos');
    assert.equal(videoConfig.path, '/api/video');
    assert.equal(videoConfig.provider, 'mux');
    assert.deepStrictEqual(videoConfig.providerConfig, {});
  });

  it('keeps the config when the module is evaluated again', async () => {
    // Like next.config setting the config and an API route that bundles its own copy of the module.
    const authorize = () => false;
    setVideoConfig({ provider: 'amazon-s3', remoteSources: { authorize } });

    const secondInstance = '../src/config.ts?instance=api-route';
    await import(secondInstance);

    const videoConfig = await getVideoConfig();
    assert.equal(videoConfig.provider, 'amazon-s3');
    assert.strictEqual(videoConfig.remoteSources?.authorize, authorize);
  });
});
