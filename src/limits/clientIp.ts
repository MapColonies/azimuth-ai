import { isIP } from 'node:net';

const IPV6_HEXTETS = 8;
const IPV6_PREFIX_HEXTETS = 4;
const IPV4_MAPPED_PREFIX = '::ffff:';
const HEXTET_RADIX = 16;
const UNKNOWN_PEER = 'unknown';
const IPV4 = 4;
const IPV6 = 6;

/** Strips a port: `1.2.3.4:5678` and `[2001:db8::1]:5678`. A bare IPv6 address is returned as is. */
function stripPort(entry: string): string {
  const bracketed = /^\[([^\]]+)](?::\d+)?$/.exec(entry);
  if (bracketed?.[1] !== undefined) {
    return bracketed[1];
  }
  const v4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(entry);
  return v4WithPort?.[1] ?? entry;
}

/** The first 64 bits of an IPv6 address, which is what a single subscriber controls, so rotating the host part is no escape. */
function ipv6Prefix(address: string): string {
  const [head = '', tail] = address.split('%')[0]?.split('::') ?? [];
  const toHextets = (part: string): string[] => (part === '' ? [] : part.split(':'));
  const headHextets = toHextets(head);
  const tailHextets = tail === undefined ? [] : toHextets(tail);
  const zeros = tail === undefined ? [] : new Array<string>(Math.max(0, IPV6_HEXTETS - headHextets.length - tailHextets.length)).fill('0');
  return [...headHextets, ...zeros, ...tailHextets]
    .slice(0, IPV6_PREFIX_HEXTETS)
    .map((hextet) => parseInt(hextet, HEXTET_RADIX).toString(HEXTET_RADIX))
    .join(':')
    .concat('::/64');
}

/** The key a client is counted under: IPv4 as is (also when IPv4-mapped), IPv6 by its /64 prefix. */
function normalizeIp(address: string): string {
  const lower = address.toLowerCase();
  if (lower.startsWith(IPV4_MAPPED_PREFIX) && isIP(lower.slice(IPV4_MAPPED_PREFIX.length)) === IPV4) {
    return lower.slice(IPV4_MAPPED_PREFIX.length);
  }
  return isIP(lower.split('%')[0] ?? '') === IPV6 ? ipv6Prefix(lower) : lower;
}

/**
 * The client IP behind `trustedHops` proxies. Each trusted proxy appends the address of its peer to `X-Forwarded-For`, so the
 * client is the entry `trustedHops` places from the RIGHT. Everything left of it was written by the client (or an untrusted
 * proxy) and is never used: a spoofed `X-Forwarded-For: 1.2.3.4` only adds entries to the left.
 *
 * Falls back to the socket peer when the header is missing, shorter than the trusted hop count (the request did not come through
 * the proxies) or holds no IP at that place. That fails safe: the peer is then the real source, or the router, which merely
 * groups its clients together.
 */
function resolveClientIp(forwardedFor: string | undefined, socketAddress: string | undefined, trustedHops: number): string {
  const peer = normalizeIp(socketAddress ?? UNKNOWN_PEER);
  if (trustedHops <= 0 || forwardedFor === undefined) {
    return peer;
  }
  const entries = forwardedFor
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '');
  const entry = entries[entries.length - trustedHops];
  if (entry === undefined) {
    return peer;
  }
  const address = stripPort(entry);
  return isIP(address.split('%')[0] ?? '') === 0 ? peer : normalizeIp(address);
}

export { resolveClientIp, normalizeIp };
