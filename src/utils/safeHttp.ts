import axios from 'axios';
import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';

// ============================================================================
// Outbound HTTP to customer-supplied URLs (alert webhooks)
// ----------------------------------------------------------------------------
// A webhook URL is attacker-controlled input that our servers connect to, so it
// must not reach loopback, private or link-local addresses (other containers,
// cloud metadata). Checking the hostname up front is not enough: DNS can answer
// differently at connect time, and a public URL can redirect to a private one.
// The address is therefore checked inside the socket's own DNS lookup, and
// literal IPs are checked again on every redirect.
//
// Self-hosted installs that legitimately post to an internal address can set
// ALLOW_PRIVATE_WEBHOOK_TARGETS=true.
// ============================================================================
const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;

const blocked = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['::', 96],         // unspecified, loopback, deprecated IPv4-compatible
  ['64:ff9b::', 96],  // NAT64: embeds an IPv4 address
  ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32],
  ['2002::', 16],     // 6to4: embeds an IPv4 address
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) blocked.addSubnet(address, prefix, 'ipv6');

const privateTargetsAllowed = () => process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS === 'true';

export class BlockedTargetError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'BlockedTargetError';
  }
}

export const isPublicAddress = (address: string): boolean => {
  const family = net.isIP(address);
  if (family === 0) return false;
  if (family === 4) return !blocked.check(address, 'ipv4');
  // IPv4-mapped (::ffff:a.b.c.d) is matched against the IPv4 rules by BlockList.
  return !blocked.check(address, 'ipv6');
};

/** Validates a URL's shape. DNS names are resolved and checked on connect. */
export const assertSafeUrl = (value: unknown): URL => {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw new BlockedTargetError('The webhook URL is not valid');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new BlockedTargetError('The webhook URL must start with http:// or https://');
  }
  if (!privateTargetsAllowed()) {
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (host === 'localhost' || host.endsWith('.localhost') || (net.isIP(host) !== 0 && !isPublicAddress(host))) {
      throw new BlockedTargetError('The webhook URL must not point to a private address');
    }
  }
  return url;
};

/** dns.lookup replacement that refuses names resolving to a private address. */
export const guardedLookup = (hostname: string, options: any, callback: any): void => {
  dns.lookup(hostname, { ...options, all: true }, (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => {
    if (err) return callback(err);
    // Reject the whole answer rather than filtering it: a mixed public/private
    // answer is a rebinding attempt, not a configuration we need to support.
    if (!privateTargetsAllowed() && addresses.some((entry) => !isPublicAddress(entry.address))) {
      return callback(new BlockedTargetError(`${hostname} resolves to a private address`));
    }
    if (options?.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

const httpAgent = new http.Agent({ lookup: guardedLookup } as http.AgentOptions);
const httpsAgent = new https.Agent({ lookup: guardedLookup } as https.AgentOptions);

export interface SafeRequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

/** Sends a request to a customer-supplied URL. The response body is discarded. */
export const sendToCustomerUrl = async (
  target: string,
  { method = 'POST', headers = {}, body }: SafeRequestInit,
): Promise<{ ok: boolean; status: number }> => {
  const url = assertSafeUrl(target);
  const response = await axios.request({
    url: url.toString(),
    method,
    headers,
    data: body,
    httpAgent,
    httpsAgent,
    proxy: false, // an HTTP_PROXY would resolve the name itself and skip the guard
    timeout: TIMEOUT_MS,
    signal: AbortSignal.timeout(TIMEOUT_MS),
    maxRedirects: MAX_REDIRECTS,
    beforeRedirect: (options) => { assertSafeUrl(options.href); },
    responseType: 'stream',
    transformRequest: [(data) => data], // the body is already serialized and signed
    validateStatus: () => true,
  });
  response.data.destroy();
  return { ok: response.status >= 200 && response.status < 300, status: response.status };
};
