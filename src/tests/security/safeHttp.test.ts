import './setup';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { assertSafeUrl, guardedLookup, isPublicAddress, sendToCustomerUrl } from '../../utils/safeHttp';

afterEach(() => { delete process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS; });

test('classifies addresses', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.17.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:a00:1', '64:ff9b::7f00:1', '2002:7f00:1::', 'nonsense']) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of ['1.1.1.1', '172.32.0.1', '162.159.128.233', '2606:4700::1111', '::ffff:1.1.1.1']) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
});

test('refuses private and non-HTTP URLs, including disguised ones', () => {
  for (const url of ['http://localhost:27017', 'http://127.0.0.1', 'http://2130706433', 'http://0x7f.1', 'http://[::1]/',
    'http://169.254.169.254/latest/meta-data', 'http://localhost./', 'ftp://example.com', 'file:///etc/passwd', 'not a url']) {
    assert.throws(() => assertSafeUrl(url), /webhook URL/, url);
  }
  assert.equal(assertSafeUrl('https://hooks.slack.com/services/x').hostname, 'hooks.slack.com');
});

test('refuses a hostname that resolves to a private address at connect time', async () => {
  const error = await new Promise<any>((resolve) => guardedLookup('localhost', { all: true }, resolve));
  assert.match(error.message, /private address/);
});

const listen = async (handler: http.RequestListener) => {
  const server = http.createServer(handler).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` };
};

test('refuses a redirect to a private address', async () => {
  let hits = 0;
  const { server, url } = await listen((req, res) => {
    hits++;
    delete process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS; // only the first hop is trusted
    res.writeHead(307, { Location: '/internal' }).end();
  });
  process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS = 'true';
  await assert.rejects(sendToCustomerUrl(url, { body: '{}' }), /private address/);
  assert.equal(hits, 1);
  server.close();
});

test('delivers the exact body, method and headers, and reports the status', async () => {
  process.env.ALLOW_PRIVATE_WEBHOOK_TARGETS = 'true';
  const body = JSON.stringify({ text: 'é ✓ "quoted"' });
  let received: any;
  const { server, url } = await listen((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c)).on('end', () => {
      received = { method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString() };
      res.writeHead(req.url === '/fail' ? 500 : 204).end();
    });
  });
  const sent = { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Senzor-Signature': 'sha256=abc' }, body };
  assert.deepEqual(await sendToCustomerUrl(url, sent), { ok: true, status: 204 });
  assert.equal(received.body, body);
  assert.equal(received.method, 'PUT');
  assert.equal(received.headers['content-type'], 'application/json');
  assert.equal(received.headers['x-senzor-signature'], 'sha256=abc');
  assert.deepEqual(await sendToCustomerUrl(`${url}fail`, sent), { ok: false, status: 500 });
  server.close();
});
