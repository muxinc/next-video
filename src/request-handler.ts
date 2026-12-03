import type { NextApiRequest, NextApiResponse } from 'next';
import { callHandler } from './process.js';
import { assertSafeAssetSource, createAsset, getAsset } from './assets.js';
import { getVideoConfig } from './config.js';
import log from './utils/logger.js';

type IncomingRequest = Request | NextApiRequest;

// App Router
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const url = searchParams.get('url');
  const { status, data } = await getRequest(url);
  // @ts-ignore - Response.json() is only valid from TypeScript 5.2
  return Response.json(data, { status });
}

// App Router
export async function POST(request: Request) {
  const { url } = await request.json();
  const { status, data } = await postRequest(url, request);
  // @ts-ignore - Response.json() is only valid from TypeScript 5.2
  return Response.json(data, { status });
}

// Pages Router
export default async function handler(req: NextApiRequest, res: NextApiResponse) {

  if (req.method === 'POST') {
    const { status, data } = await postRequest(String(req.body.url), req);
    res.status(status).json(data);
    return;
  }

  const { status, data } = await getRequest(String(req.query.url));
  res.status(status).json(data);
}

async function getRequest(url?: string | null) {
  if (!url) {
    return {
      status: 400,
      data: { error: 'url parameter is required' }
    };
  }

  try {
    await assertSafeAssetSource(url);
  } catch {
    return { status: 404, data: { error: 'asset not found' } };
  }

  let asset;
  try {
    asset = await getAsset(url);
  } catch {

    // In dev mode we try to create the asset if it doesn't exist on a GET request.
    const isDevMode = process.env.NODE_ENV === 'development';

    if (isDevMode) {
      asset = await createAsset(url);

      if (asset) {
        const videoConfig = await getVideoConfig();
        await callHandler('request.video.added', asset, videoConfig);

        return { status: 200, data: asset };
      } else {
        return { status: 500, data: { error: 'could not create asset' } };
      }
    }

    return { status: 404, data: { error: 'asset not found' } };
  }

  return { status: 200, data: asset };
}

async function postRequest(url: string | null | undefined, request: IncomingRequest) {
  if (!url) {
    return {
      status: 400,
      data: { error: 'url parameter is required' }
    };
  }

  if (!(await isAuthorized(request, url))) {
    return { status: 403, data: { error: 'not authorized' } };
  }

  try {
    await assertSafeAssetSource(url);
  } catch {
    return { status: 404, data: { error: 'asset not found' } };
  }

  let asset;
  try {
    asset = await createAsset(url);

    if (!asset) {
      return { status: 500, data: { error: 'could not create asset' } };
    }

    const videoConfig = await getVideoConfig();
    await callHandler('request.video.added', asset, videoConfig);

    return { status: 200, data: asset };
  } catch (err) {
    log.error('Error importing the requested file:', url);
    console.error(err);
    return { status: 500, data: { error: 'could not create asset' } };
  }
}

// `remoteSources.authorize` lets apps restrict who can import videos through this route.
// Only `true` allows the import, so a callback that returns something else by mistake
// (a header value, a user object) doesn't open the route. If it throws, so does the request.
async function isAuthorized(request: IncomingRequest, url: string) {
  const { remoteSources } = await getVideoConfig();
  if (!remoteSources?.authorize) return true;
  return (await remoteSources.authorize(toFetchRequest(request), url)) === true;
}

// The Pages Router passes a Node request, so `authorize` gets a Fetch API Request either way.
function toFetchRequest(request: IncomingRequest): Request {
  if (request instanceof Request) return request;

  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    for (const item of [value].flat()) {
      if (item !== undefined) headers.append(name, item);
    }
  }

  let url;
  try {
    url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
  } catch {
    url = new URL(request.url ?? '/', 'http://localhost');
  }

  return new Request(url, { method: request.method, headers });
}
