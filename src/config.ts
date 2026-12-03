import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { cwd } from 'node:process';
import type { NextConfig } from 'next';
import { Asset } from './assets';

/**
 * Video configurations
 */
export type VideoConfigComplete = {
  /** The folder in your project where you will put all video source files. */
  folder: string;

  /** The route of the video API request for string video source URLs. */
  path: string;

  /* The default provider that will deliver your video. */
  provider: keyof ProviderConfig;

  /* Config by provider. */
  providerConfig: ProviderConfig;

  /* An function to retrieve asset data, by default use the filesystem */
  loadAsset: (assetPath: string) => Promise<Asset | undefined>;

  /* An function to save asset data, by default use the filesystem */
  saveAsset: (assetPath: string, asset: Asset) => Promise<void>;

  /* An function to update asset data, by default use the filesystem */
  updateAsset: (assetPath: string, asset: Asset) => Promise<void>;

  /* An optional function to generate the local asset path for remote sources. */
  remoteSourceAssetPath?: (url: string) => string;

  /* Optional restrictions for importing remote (http/https) video sources. */
  remoteSources?: RemoteSourcesConfig;
};

export type RemoteSourcesConfig = {
  /**
   * Called before a POST request to the API route imports a video. Return `true`
   * to allow it; anything else rejects it with a 403, and if it throws the request
   * fails. The request body has already been read, so check
   * headers or cookies instead. GET requests that import string sources in
   * development don't go through it.
   */
  authorize?: (request: Request, url: string) => boolean | Promise<boolean>;

  /**
   * Remote sources that resolve to loopback, private, link-local or other non-public
   * addresses are rejected, so the API route can't be used to read internal services.
   * List the hostnames allowed to resolve to those addresses, e.g. `['localhost']`,
   * or set `true` to turn the check off. Only `true` makes remote sources go through
   * a global dispatcher set with undici's `setGlobalDispatcher`, like a proxy or an
   * `Agent` with its own CA. For a custom CA, `NODE_EXTRA_CA_CERTS` works without it.
   *
   * Anyone who can call the API route can read an allowed host on any port or path,
   * so use this only in development or together with `authorize`.
   *
   * Only applies to providers that download the source themselves:
   * amazon-s3, backblaze, cloudflare-r2 and vercel-blob.
   */
  allowPrivateHosts?: boolean | string[];

  /**
   * Maximum size of a remote source in bytes. Larger sources are rejected, and so are
   * sources without a Content-Length header or with a compressed body, because their
   * size can't be checked before uploading.
   * Only applies to providers that download the source themselves.
   */
  maxSize?: number;

  /**
   * Content types a remote source can have, e.g. `['video/*']`. Others are rejected.
   * Only applies to providers that download the source themselves.
   */
  allowedContentTypes?: string[];
};

export type NewAssetSettings = {
  videoQuality?: 'basic' | 'plus' | 'premium';
  maxResolutionTier?: '1080p' | '1440p' | '2160p';
};

export type ProviderConfig = {
  mux?: {
    generateAssetKey: undefined;
    videoQuality?: 'basic' | 'plus' | 'premium';
    newAssetSettings?: Record<string, NewAssetSettings>;
  };

  'vercel-blob'?: {
    /* An optional function to generate the bucket asset key. */
    generateAssetKey?: (filePathOrURL: string, folder: string) => string;
  };

  backblaze?: {
    endpoint: string;
    bucket?: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    /* An optional function to generate the bucket asset key. */
    generateAssetKey?: (filePathOrURL: string, folder: string) => string;
  };

  'amazon-s3'?: {
    endpoint: string;
    bucket?: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    region?: string;
    /* An optional function to generate the bucket asset key. */
    generateAssetKey?: (filePathOrURL: string, folder: string) => string;
  };

  'cloudflare-r2'?: {
    endpoint: string;
    bucket?: string;
    bucketUrlPublic?: string;
    accessKeyId?: string;
    secretAccessKey?: string;
    apiToken?: string;
    /* An optional function to generate the bucket asset key. */
    generateAssetKey?: (filePathOrURL: string, folder: string) => string;
  };
};

export type VideoConfig = Partial<VideoConfigComplete>;

export const videoConfigDefault: VideoConfigComplete = {
  folder: 'videos',
  path: '/api/video',
  provider: 'mux',
  providerConfig: {},
  loadAsset: async function (assetPath: string): Promise<Asset | undefined> {
    const file = await readFile(assetPath);
    const asset = JSON.parse(file.toString());
    return asset;
  },
  saveAsset: async function (assetPath: string, asset: Asset): Promise<void> {
    try {
      await mkdir(path.dirname(assetPath), { recursive: true });
      await writeFile(assetPath, JSON.stringify(asset), {
        flag: 'wx',
      });
    } catch (err: any) {
      if (err.code === 'EEXIST') {
        // The file already exists, and that's ok in this case. Ignore the error.
        return;
      }
      throw err;
    }
  },
  updateAsset: async function (assetPath: string, asset: Asset): Promise<void> {
    await writeFile(assetPath, JSON.stringify(asset));
  }
};

declare global {
  var __nextVideo: {
    configComplete: VideoConfigComplete;
    configIsDefined: boolean;
  }
}

// globalThis is used here because in Next 15 when a next.config.ts is transpiled and imported
// I believe this module is imported again in a different context and the module state is lost.
// The same happens when the API route bundles its own copy of this module, so only set the
// defaults once: resetting them would drop the config `withNextVideo` set in next.config.

globalThis.__nextVideo ??= {
  configComplete: videoConfigDefault,
  configIsDefined: false
};

export function setVideoConfig(videoConfig?: VideoConfig): VideoConfigComplete {
  globalThis.__nextVideo.configIsDefined = true;
  globalThis.__nextVideo.configComplete = { ...videoConfigDefault, ...videoConfig };
  return globalThis.__nextVideo.configComplete;
}

/**
 * The video config is set in `next.config.js` and passed to the `withNextVideo` function.
 * The video config is then stored via the `setVideoConfig` function.
 */
export async function getVideoConfig(): Promise<VideoConfigComplete> {
  // This condition is only true for the next-video CLI commands.
  if (!globalThis.__nextVideo.configIsDefined) {
    try {
      const nextConfigModule = (await import(/* webpackIgnore: true */ 'next/dist/server/config.js')).default;
      const loadNextConfig = ((nextConfigModule as any).default ?? nextConfigModule) as typeof nextConfigModule;
      await loadNextConfig('phase-development-server', cwd());
    } catch (err) {
      console.error(err);
    }
  }
  return globalThis.__nextVideo.configComplete;
}
