import assert from 'node:assert';
import dns from 'node:dns';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { after, afterEach, before, describe, mock, test } from 'node:test';
import { Agent, MockAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { BlockedRemoteSourceError, fetchRemoteSource, isPublicAddress } from '../../src/utils/remote-fetch.js';

describe('isPublicAddress', () => {
  for (const address of [
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '100.100.100.200',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::127.0.0.1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '::ffff:0:a00:1',
    '64:ff9b::7f00:1',
    '64:ff9b::10.0.0.1',
    '64:ff9b::169.254.169.254',
    '64:ff9b:1::a00:1',
    '100::1',
    '2001::1',
    '2001:db8::1',
    '2002:a00:1::1',
    '3fff::1',
    'fc00::1',
    'fd00:ec2::254',
    'fe80::1',
    'fec0::1',
    'ff02::1',
    'dead:beef::1',
    'localhost',
    'not-an-ip',
  ]) {
    test(`rejects ${address}`, () => {
      assert.strictEqual(isPublicAddress(address), false);
    });
  }

  for (const address of [
    '8.8.8.8',
    '1.1.1.1',
    '172.32.0.1',
    '100.128.0.1',
    '::ffff:8.8.8.8',
    '64:ff9b::8.8.8.8',
    '64:ff9b::101:101',
    '2606:4700:4700::1111',
    '2a00:1450:4001::200e',
  ]) {
    test(`allows ${address}`, () => {
      assert.strictEqual(isPublicAddress(address), true);
    });
  }
});

describe('fetchRemoteSource', () => {
  let server: http.Server;
  let port: number;
  let hits = 0;

  before(async () => {
    server = http.createServer((req, res) => {
      hits++;
      if (req.url === '/redirect') {
        res.writeHead(302, { location: `http://[::1]:${port}/secret` });
        res.end();
        return;
      }
      res.end('internal secret');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
  });

  for (const host of [
    '127.0.0.1',
    'localhost',
    '[::1]',
    '[::]',
    '[::ffff:127.0.0.1]',
    '0.0.0.0',
    '0',
    '127.1',
    '2130706433',
  ]) {
    test(`blocks http://${host} by default`, async () => {
      const before = hits;
      await assert.rejects(fetchRemoteSource(`http://${host}:${port}/secret`), BlockedRemoteSourceError);
      assert.strictEqual(hits, before);
    });
  }

  test('fetches from hosts in allowPrivateHosts', async () => {
    const response = await fetchRemoteSource(`http://127.0.0.1:${port}/secret`, {
      allowPrivateHosts: ['127.0.0.1'],
    });
    assert.strictEqual(await response.text(), 'internal secret');
  });

  test('matches allowPrivateHosts without case', async () => {
    const response = await fetchRemoteSource(`http://localhost:${port}/secret`, {
      allowPrivateHosts: ['LocalHost'],
    });
    assert.strictEqual(await response.text(), 'internal secret');
  });

  test('still blocks other hosts when allowPrivateHosts is a list', async () => {
    await assert.rejects(
      fetchRemoteSource(`http://localhost:${port}/secret`, { allowPrivateHosts: ['127.0.0.1'] }),
      BlockedRemoteSourceError
    );
  });

  test('revalidates redirect targets', async () => {
    await assert.rejects(
      fetchRemoteSource(`http://127.0.0.1:${port}/redirect`, { allowPrivateHosts: ['127.0.0.1'] }),
      BlockedRemoteSourceError
    );
  });

  test('skips the check when allowPrivateHosts is true', async () => {
    const response = await fetchRemoteSource(`http://127.0.0.1:${port}/secret`, { allowPrivateHosts: true });
    assert.strictEqual(await response.text(), 'internal secret');
  });

  test('lets a redirect go to a host that is also allowed', async () => {
    // The redirect goes to [::1], where nothing listens: failing to connect means it wasn't blocked.
    const error = await fetchRemoteSource(`http://127.0.0.1:${port}/redirect`, {
      allowPrivateHosts: ['127.0.0.1', '[::1]'],
    }).then(
      () => undefined,
      (err) => err
    );
    assert.ok(!(error instanceof BlockedRemoteSourceError), String(error));
  });
});

// DNS answers are checked when connecting, for every address a hostname resolves to.
describe('fetchRemoteSource with DNS answers', () => {
  const answers: Record<string, { address: string; family: number }[]> = {
    'internal.example': [{ address: '10.1.2.3', family: 4 }],
    'mixed.example': [
      { address: '93.184.215.14', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ],
    'metadata.example': [{ address: '::ffff:169.254.169.254', family: 6 }],
    'nat64.example': [{ address: '64:ff9b::7f00:1', family: 6 }],
    'empty.example': [],
  };
  const lookups: string[] = [];

  before(() => {
    const original = dns.lookup;
    mock.method(dns, 'lookup', (hostname: string, options: any, callback: any) => {
      if (typeof options === 'function') [callback, options] = [options, {}];
      const addresses = answers[hostname];
      if (!addresses) return original(hostname, options, callback);
      lookups.push(hostname);
      process.nextTick(() =>
        options?.all ? callback(null, addresses) : callback(null, addresses[0]?.address, addresses[0]?.family)
      );
    });
    // Update the `lookup` that remote-fetch imported from node:dns.
    syncBuiltinESMExports();
  });

  after(() => {
    mock.restoreAll();
    syncBuiltinESMExports();
  });

  for (const [hostname, address] of [
    ['internal.example', '10.1.2.3'],
    ['mixed.example', '10.0.0.1'],
    ['metadata.example', '::ffff:169.254.169.254'],
    ['nat64.example', '64:ff9b::7f00:1'],
    ['empty.example', 'no address'],
  ]) {
    test(`blocks ${hostname} because it resolves to ${address}`, async () => {
      const error = await fetchRemoteSource(`http://${hostname}/video.mp4`).catch((err) => err);

      assert.ok(error instanceof BlockedRemoteSourceError, String(error));
      assert.strictEqual(error.hostname, hostname);
      assert.strictEqual(error.address, address);
    });
  }

  test('checks the DNS answer again on every new connection', async () => {
    const before = lookups.filter((hostname) => hostname === 'internal.example').length;

    await assert.rejects(fetchRemoteSource('http://internal.example/a.mp4'), BlockedRemoteSourceError);
    await assert.rejects(fetchRemoteSource('http://internal.example/b.mp4'), BlockedRemoteSourceError);

    assert.strictEqual(lookups.filter((hostname) => hostname === 'internal.example').length, before + 2);
  });
});

describe('fetchRemoteSource and the global undici dispatcher', () => {
  const originalDispatcher = getGlobalDispatcher();
  let server: http.Server;
  let origin: string;
  let instances = 0;

  before(async () => {
    server = http.createServer((req, res) => res.end('from the server'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    setGlobalDispatcher(originalDispatcher);
    mock.restoreAll();
  });

  after(() => {
    server.closeAllConnections();
    server.close();
  });

  // The warning is shown once per module, so each test loads its own copy.
  async function loadFetchRemoteSource() {
    const instance = `../../src/utils/remote-fetch.ts?instance=${++instances}`;
    return ((await import(instance)) as typeof import('../../src/utils/remote-fetch.js')).fetchRemoteSource;
  }

  function mockGlobalDispatcher() {
    const mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    mockAgent.get(origin).intercept({ path: '/video.mp4' }).reply(200, 'from the global dispatcher').persist();
    setGlobalDispatcher(mockAgent);
  }

  function warnings() {
    const log = mock.method(console, 'log', () => {});
    return () =>
      log.mock.calls.filter((call) => call.arguments.join(' ').includes('global undici dispatcher')).length;
  }

  test('only goes through the global dispatcher when allowPrivateHosts is true', async () => {
    const fetchRemoteSource = await loadFetchRemoteSource();
    mockGlobalDispatcher();
    mock.method(console, 'log', () => {});

    const listed = await fetchRemoteSource(`${origin}/video.mp4`, { allowPrivateHosts: ['127.0.0.1'] });
    assert.strictEqual(await listed.text(), 'from the server');

    const unchecked = await fetchRemoteSource(`${origin}/video.mp4`, { allowPrivateHosts: true });
    assert.strictEqual(await unchecked.text(), 'from the global dispatcher');
  });

  test('warns once when a global dispatcher is bypassed', async () => {
    const fetchRemoteSource = await loadFetchRemoteSource();
    mockGlobalDispatcher();
    const count = warnings();

    await (await fetchRemoteSource(`${origin}/video.mp4`, { allowPrivateHosts: ['127.0.0.1'] })).text();
    await (await fetchRemoteSource(`${origin}/video.mp4`, { allowPrivateHosts: ['127.0.0.1'] })).text();

    assert.strictEqual(count(), 1);
  });

  test('does not warn when allowPrivateHosts is true', async () => {
    const fetchRemoteSource = await loadFetchRemoteSource();
    mockGlobalDispatcher();
    const count = warnings();

    await (await fetchRemoteSource(`${origin}/video.mp4`, { allowPrivateHosts: true })).text();

    assert.strictEqual(count(), 0);
  });

  test('does not warn when the global dispatcher is an Agent', async () => {
    // Like the default one. A custom Agent can't be told apart from it, as the README says.
    const fetchRemoteSource = await loadFetchRemoteSource();
    setGlobalDispatcher(new Agent());
    const count = warnings();

    await (await fetchRemoteSource(`${origin}/video.mp4`, { allowPrivateHosts: ['127.0.0.1'] })).text();

    assert.strictEqual(count(), 0);
  });
});
