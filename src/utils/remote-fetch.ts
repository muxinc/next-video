import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns';
import type { LookupAddress, LookupOptions } from 'node:dns';
import { Agent, buildConnector, fetch as uFetch, getGlobalDispatcher } from 'undici';
import log from './logger.js';

// Remote video sources are fetched from the application server's network, so a
// URL pointing at loopback, private, link-local (cloud metadata) or otherwise
// non-public addresses would let callers read internal services.
const nonPublicRanges = new BlockList();

for (const [network, prefix] of [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
] as const) {
  // BlockList also matches IPv4 rules against IPv4-mapped addresses (::ffff:a.b.c.d).
  nonPublicRanges.addSubnet(network, prefix, 'ipv4');
  // A NAT64 gateway connects to the IPv4 address embedded in 64:ff9b::a.b.c.d.
  nonPublicRanges.addSubnet(`64:ff9b::${network}`, 96 + prefix, 'ipv6');
}

for (const [network, prefix] of [
  ['2001::', 32], // Teredo
  ['2001:2::', 48], // benchmarking
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4
  ['3fff::', 20], // documentation
] as const) {
  nonPublicRanges.addSubnet(network, prefix, 'ipv6');
}

// IPv6 addresses also have to be global unicast, or embed an IPv4 address that's
// checked above. This leaves out loopback, unique local, link-local, multicast and
// unassigned addresses.
const publicIPv6Space = new BlockList();
publicIPv6Space.addSubnet('2000::', 3, 'ipv6'); // global unicast
publicIPv6Space.addSubnet('::ffff:0:0', 96, 'ipv6'); // IPv4-mapped
publicIPv6Space.addSubnet('64:ff9b::', 96, 'ipv6'); // NAT64, e.g. on IPv6-only networks with DNS64

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !nonPublicRanges.check(address, 'ipv4');
  if (family === 6) return publicIPv6Space.check(address, 'ipv6') && !nonPublicRanges.check(address, 'ipv6');
  return false;
}

export class BlockedRemoteSourceError extends Error {
  code = 'ERR_BLOCKED_REMOTE_SOURCE';
  hostname: string;
  address: string;

  constructor(hostname: string, address: string) {
    super(
      hostname === address
        ? `${address} is not a public address.`
        : `${hostname} resolves to ${address}, which is not a public address.`
    );
    this.name = 'BlockedRemoteSourceError';
    this.hostname = hostname;
    this.address = address;
  }
}

function normalizeHost(host: string) {
  return host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

// Only connects to public addresses, except for the `allowedHosts`. Addresses are
// checked at connect time, for the first request and every redirect, and the socket
// connects to the address that was checked, so DNS rebinding can't swap it.
export function createRemoteSourceDispatcher(allowedHosts: string[] = []) {
  const allowed = new Set(allowedHosts.map(normalizeHost));

  const lookup = (hostname: string, options: LookupOptions, callback: LookupCallback) => {
    dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, []);

      const blocked = addresses.find(({ address }) => !isPublicAddress(address));
      if (blocked || addresses.length === 0) {
        return callback(new BlockedRemoteSourceError(hostname, blocked?.address ?? 'no address'), []);
      }

      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };

  const connectPublic = buildConnector({ lookup });
  const connectAny = buildConnector({});

  return new Agent({
    connect(options, callback) {
      const hostname = normalizeHost(options.hostname);

      if (allowed.has(hostname)) {
        connectAny(options, callback);
      } else if (isIP(hostname) && !isPublicAddress(hostname)) {
        // Node skips `lookup` for IP literals, so check those here.
        callback(new BlockedRemoteSourceError(hostname, hostname), null);
      } else {
        connectPublic(options, callback);
      }
    },
  });
}

let cachedDispatcher: { key: string; dispatcher: Agent } | undefined;

function getRemoteSourceDispatcher(allowedHosts: string[]) {
  const key = allowedHosts.map(normalizeHost).sort().join(',');
  if (cachedDispatcher?.key !== key) {
    cachedDispatcher = { key, dispatcher: createRemoteSourceDispatcher(allowedHosts) };
  }
  return cachedDispatcher.dispatcher;
}

let checkedGlobalDispatcher = false;

// Our own dispatcher bypasses one set with undici's `setGlobalDispatcher`
// (e.g. a proxy), so say so once instead of failing with a network error.
function warnIfGlobalDispatcherIsBypassed() {
  if (checkedGlobalDispatcher) return;
  checkedGlobalDispatcher = true;

  // The default is an Agent, from this copy of undici or from the one in Node. The name
  // check covers Node's, and `instanceof` a bundled copy whose class names were minified.
  // A custom Agent (e.g. with its own CA) can't be told apart from the default, so it
  // gets no warning; the `allowPrivateHosts` docs cover that case.
  const dispatcher = getGlobalDispatcher();
  const name = dispatcher?.constructor?.name;
  if (!dispatcher || dispatcher instanceof Agent || name === 'Agent') return;

  log.warning(
    `next-video fetches remote sources with its own dispatcher to block private network addresses, ` +
      `so your global undici dispatcher (${name || 'custom'}) isn't used for them. If remote sources have to go ` +
      `through it (e.g. a proxy), set \`remoteSources.allowPrivateHosts: true\` in your next-video config.`
  );
}

export type FetchRemoteSourceOptions = {
  /** Hostnames allowed to resolve to non-public addresses, or `true` to skip the check. */
  allowPrivateHosts?: boolean | string[];
};

export async function fetchRemoteSource(url: string, { allowPrivateHosts = false }: FetchRemoteSourceOptions = {}) {
  // Turning the check off keeps the previous behavior, global dispatcher included.
  if (allowPrivateHosts === true) return uFetch(url);

  warnIfGlobalDispatcherIsBypassed();
  const dispatcher = getRemoteSourceDispatcher(Array.isArray(allowPrivateHosts) ? allowPrivateHosts : []);

  try {
    return await uFetch(url, { dispatcher });
  } catch (err) {
    // undici wraps connection errors in a generic `fetch failed` TypeError.
    const cause = (err as { cause?: unknown })?.cause;
    if (cause instanceof BlockedRemoteSourceError) throw cause;
    throw err;
  }
}
