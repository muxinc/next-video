import * as path from 'node:path';
import chalk from 'chalk';

import { getVideoConfig } from '../config.js';
import { updateAsset } from '../assets.js';
import { isRemote } from './utils.js';
import log from './logger.js';
import { BlockedRemoteSourceError, fetchRemoteSource } from './remote-fetch.js';

import type { ProviderConfig } from '../config.js';

/**
 * Downloads a remote source for the providers that upload it themselves, applying the
 * `remoteSources` config. If the source is rejected, it's logged, the asset gets the
 * `error` status and this returns undefined.
 */
export async function fetchRequestedFile(url: string) {
  const { remoteSources = {} } = await getVideoConfig();
  const { allowPrivateHosts, maxSize, allowedContentTypes } = remoteSources;

  let response;
  try {
    response = await fetchRemoteSource(url, { allowPrivateHosts });
  } catch (err) {
    if (err instanceof BlockedRemoteSourceError) {
      return rejectRemoteSource(
        url,
        err.message,
        `If you trust this host, add "${err.hostname}" to \`remoteSources.allowPrivateHosts\` in your next-video config.`
      );
    }
    throw err;
  }

  const contentType = response.headers.get('content-type') ?? '';
  if (allowedContentTypes && !isAllowedContentType(contentType, allowedContentTypes)) {
    await response.body?.cancel();
    return rejectRemoteSource(url, `Content type "${contentType}" isn't in \`remoteSources.allowedContentTypes\`.`);
  }

  const contentLength = response.headers.get('content-length');
  const size = Number(contentLength);

  // The size is only checked before uploading: erroring the body stream in the middle
  // of an S3 upload crashes the process. Without a Content-Length, or with a compressed
  // body, the size can't be known up front.
  if (maxSize !== undefined) {
    const encoding = response.headers.get('content-encoding');
    const reason =
      !contentLength || !Number.isFinite(size)
        ? `It has no Content-Length, so its size can't be checked against \`remoteSources.maxSize\`.`
        : encoding && encoding !== 'identity'
          ? `It's compressed (Content-Encoding: ${encoding}), so its size can't be checked against \`remoteSources.maxSize\`.`
          : size > maxSize
            ? `Its size (${size} bytes) is over \`remoteSources.maxSize\` (${maxSize} bytes).`
            : undefined;

    if (reason) {
      await response.body?.cancel();
      return rejectRemoteSource(url, reason);
    }
  }

  if (!response.body) {
    log.error('Error fetching the requested file:', url);
    return;
  }

  return { size, stream: response.body };
}

function isAllowedContentType(contentType: string, allowedContentTypes: string[]) {
  const mimeType = contentType.split(';')[0].trim().toLowerCase();
  return allowedContentTypes.some((allowed) => {
    const pattern = allowed.trim().toLowerCase();
    return pattern.endsWith('/*') ? mimeType.startsWith(pattern.slice(0, -1)) : mimeType === pattern;
  });
}

async function rejectRemoteSource(url: string, reason: string, hint?: string) {
  const details = [reason, hint].filter(Boolean).map((line) => `  ${chalk.gray('>')} ${line}`);
  log.error(log.label('Remote source rejected:'), [url, ...details].join('\n'));
  await updateAsset(url, { status: 'error' });
  return undefined;
}

export async function createAssetKey(filePathOrURL: string, provider: keyof ProviderConfig) {
  const { folder, providerConfig } = await getVideoConfig();
  const config = providerConfig[provider];
  const { generateAssetKey = defaultGenerateAssetKey } = config ?? {};
  return generateAssetKey(filePathOrURL, folder);
}

function defaultGenerateAssetKey(filePathOrURL: string, folder: string) {
  // By default local imports keep the same local folder structure.
  if (!isRemote(filePathOrURL)) return filePathOrURL;

  const url = new URL(filePathOrURL);

  // Remote imports are stored in the configured videos folder with just the file name.
  // This could easily lead to collisions if the same file name is used in different
  // remote sources. There are many ways to generate unique asset keys from remote sources,
  // so we leave this up to the user to configure if needed.
  return path.posix.join(folder, path.basename(decodeURIComponent(url.pathname)));
}
