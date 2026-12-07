import { describe, it, expect } from 'vitest';
import { resolveClientIp, normalizeIp } from '@src/limits/clientIp';

const ROUTER = '10.128.2.7';

describe('resolveClientIp', () => {
  it('should take the entry the router appended, the last one, with one trusted hop', () => {
    expect(resolveClientIp('203.0.113.9', ROUTER, 1)).toBe('203.0.113.9');
  });

  it('should never trust the left-most value a client wrote', () => {
    // the client claims to be 1.2.3.4; the router appended the real address 203.0.113.9
    expect(resolveClientIp('1.2.3.4, 203.0.113.9', ROUTER, 1)).toBe('203.0.113.9');
    expect(resolveClientIp('1.2.3.4, 5.6.7.8, 9.9.9.9, 203.0.113.9', ROUTER, 1)).toBe('203.0.113.9');
  });

  it('should trust exactly the configured number of hops', () => {
    // client -> load balancer -> router -> engine: the router appended the load balancer, which appended the client
    expect(resolveClientIp('1.2.3.4, 203.0.113.9, 192.0.2.50', ROUTER, 2)).toBe('203.0.113.9');
    expect(resolveClientIp('1.2.3.4, 203.0.113.9, 192.0.2.50', ROUTER, 3)).toBe('1.2.3.4');
  });

  it('should ignore X-Forwarded-For with zero trusted hops', () => {
    expect(resolveClientIp('1.2.3.4', ROUTER, 0)).toBe(ROUTER);
  });

  it('should fall back to the socket address when the header is missing or shorter than the trusted hops', () => {
    expect(resolveClientIp(undefined, ROUTER, 1)).toBe(ROUTER);
    expect(resolveClientIp('', ROUTER, 1)).toBe(ROUTER);
    expect(resolveClientIp('203.0.113.9', ROUTER, 2)).toBe(ROUTER);
  });

  it('should fall back to the socket address when the trusted entry is not an IP', () => {
    expect(resolveClientIp('203.0.113.9, not-an-ip', ROUTER, 1)).toBe(ROUTER);
    expect(resolveClientIp('203.0.113.9, <script>', ROUTER, 1)).toBe(ROUTER);
  });

  it('should strip ports and tolerate whitespace', () => {
    expect(resolveClientIp('  203.0.113.9:54321 ', ROUTER, 1)).toBe('203.0.113.9');
    expect(resolveClientIp('[2001:db8:1:2:3:4:5:6]:443', ROUTER, 1)).toBe('2001:db8:1:2::/64');
  });

  it('should count an IPv6 client by its /64, so rotating the host part is no escape', () => {
    const a = resolveClientIp('2001:db8:aaaa:bbbb:1:2:3:4', ROUTER, 1);
    const b = resolveClientIp('2001:db8:aaaa:bbbb:ffff::9', ROUTER, 1);
    const other = resolveClientIp('2001:db8:aaaa:cccc::1', ROUTER, 1);

    expect(a).toBe(b);
    expect(a).not.toBe(other);
  });

  it('should treat IPv4-mapped IPv6 as the IPv4 address', () => {
    expect(normalizeIp('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(resolveClientIp(undefined, '::ffff:10.128.2.7', 1)).toBe('10.128.2.7');
  });

  it('should expand :: when computing the prefix', () => {
    expect(normalizeIp('::1')).toBe('0:0:0:0::/64');
    expect(normalizeIp('2001:db8::1')).toBe('2001:db8:0:0::/64');
  });
});
