import { BlockList, isIPv4 } from 'node:net';

/** What a masked host becomes, in prose and in code. */
const HOST_MARKER = '<HOST>';

// a dot, hyphen or word character before it means the token is part of something longer (`.env.local`, `my_db.internal`)
const HOST_TOKEN = /(?<![\w.-])[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?![\w-])/gi;
const CIDR = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/;

type HostMatcher = (host: string) => boolean;

/**
 * A matcher for host patterns: `*.internal` (any host under it), an exact name (`localhost`) or an IPv4 CIDR (`10.0.0.0/8`).
 * @throws on an invalid CIDR, so a broken pattern fails the startup instead of matching nothing
 */
function hostMatcher(patterns: readonly string[]): HostMatcher {
  const exact = new Set<string>();
  const suffixes: string[] = [];
  const subnets = new BlockList();
  for (const raw of patterns) {
    const pattern = raw.trim().toLowerCase();
    const cidr = CIDR.exec(pattern);
    if (cidr !== null) {
      subnets.addSubnet(cidr[1] as string, Number(cidr[2]), 'ipv4');
    } else if (pattern.startsWith('*.')) {
      suffixes.push(pattern.slice(1));
    } else if (pattern !== '') {
      exact.add(pattern);
    }
  }
  return (host) => {
    const name = host.toLowerCase().replace(/\.$/, '');
    if (exact.has(name)) {
      return true;
    }
    if (isIPv4(name)) {
      return subnets.check(name, 'ipv4');
    }
    return suffixes.some((suffix) => name.endsWith(suffix));
  };
}

/** Every host-shaped token of the text that has a dot (`docs.example.org`, `10.1.2.3`), lowercased. */
function hostsIn(text: string): string[] {
  return [...text.matchAll(HOST_TOKEN)].map((match) => match[0].toLowerCase()).filter((host) => host.includes('.'));
}

/** The first host-shaped token of the text that `matches`, or undefined. */
function findHost(text: string, matches: HostMatcher): string | undefined {
  return [...text.matchAll(HOST_TOKEN)].find((match) => matches(match[0]))?.[0];
}

/** The text with every host-shaped token that `matches` replaced by `<HOST>`, and how many were. */
function maskHosts(text: string, matches: HostMatcher): { text: string; masked: number } {
  let masked = 0;
  const result = text.replace(HOST_TOKEN, (host) => {
    if (!matches(host)) {
      return host;
    }
    masked++;
    return HOST_MARKER;
  });
  return { text: result, masked };
}

export { HOST_MARKER, hostMatcher, hostsIn, findHost, maskHosts };
export type { HostMatcher };
