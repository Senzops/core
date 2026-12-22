import { AsyncLocalStorage } from 'async_hooks';
import dns from 'dns';
import http from 'http';
import https from 'https';
import net from 'net';
import { BlockedTargetError, isPublicAddress } from './safeHttp';

// ============================================================================
// Connections to hosts that customers monitor (uptime, databases, queues)
// ----------------------------------------------------------------------------
// With BLOCK_PRIVATE_MONITOR_TARGETS=true a monitor cannot reach loopback,
// private or link-local addresses, i.e. our own databases and other containers.
// Off by default, because self-hosted installs monitor their private network.
//
// The check sits in the socket itself and not in each driver: MongoDB, Kafka and
// Redis also connect to hosts that the server announces after the first
// connection, HTTP follows redirects, and DNS can change its answer.
// ============================================================================
const customerWork = new AsyncLocalStorage<true>();

export const blocksPrivateTargets = () => process.env.BLOCK_PRIVATE_MONITOR_TARGETS === 'true';

/** Every connection opened by `work`, now or later, is made for a customer. */
export const forCustomer = <T>(work: () => T): T => (blocksPrivateTargets() ? customerWork.run(true, work) : work());

/** The same for each method of a database or queue adapter. */
export const forCustomerAdapter = <T extends object>(adapter: T): T => Object.fromEntries(
  Object.entries(adapter).map(([name, value]) => [
    name, typeof value === 'function' ? (...args: unknown[]) => forCustomer(() => value.apply(adapter, args)) : value,
  ]),
) as T;

/**
 * Settings for axios requests made for a customer. A proxy would open the
 * connection itself, and a socket kept from an earlier request is not checked again.
 */
export const customerHttpOptions = () => (blocksPrivateTargets()
  ? { proxy: false as const, httpAgent: new http.Agent({ keepAlive: false }), httpsAgent: new https.Agent({ keepAlive: false }) }
  : {});

const publicLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '');
    // Rejected as a whole: a mixed answer is an attempt to get past this check
    if (addresses.some(({ address }) => !isPublicAddress(address))) {
      return callback(new BlockedTargetError(`${hostname} resolves to a private address`), '');
    }
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};

const connect = net.Socket.prototype.connect as (this: net.Socket, ...args: unknown[]) => net.Socket;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
  if (!customerWork.getStore()) return connect.apply(this, args);

  // net.connect() and tls.connect() pass a prepared [options, listener]
  const [first, ...rest] = Array.isArray(args[0]) ? args[0] : args;
  const listener = rest.find((arg) => typeof arg === 'function');
  const options: Partial<net.TcpNetConnectOpts & net.IpcNetConnectOpts> = typeof first === 'object' ? first
    : /^\d+$/.test(String(first)) ? { port: Number(first), host: typeof rest[0] === 'string' ? rest[0] : undefined } : { path: first };
  const host = options.host ?? 'localhost';

  if (options.path || (net.isIP(host) !== 0 && !isPublicAddress(host))) {
    process.nextTick(() => this.destroy(new BlockedTargetError('The address is private')));
    return this;
  }
  return connect.call(this, { ...options, host, lookup: publicLookup }, listener);
} as typeof connect;
