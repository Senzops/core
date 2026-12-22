import './setup';
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { assertEncryptionConfigured, decrypt, encrypt, reencrypt } from '../../utils/crypto';

const KEY_A = 'a'.repeat(32);
const KEY_B = 'b1'.repeat(32); // 64 hex digits
const PUBLIC_KEY = 'vOVH6sdmpNWjRRIqCc7rdxs01lwHzfr3';

beforeEach(() => {
  delete process.env.ENCRYPTION_KEY;
  delete process.env.ENCRYPTION_KEY_PREVIOUS;
  process.env.NODE_ENV = 'test';
});

test('production refuses to start without a usable key', () => {
  process.env.NODE_ENV = 'production';
  assert.throws(assertEncryptionConfigured, /not set/);
  process.env.ENCRYPTION_KEY = 'short';
  assert.throws(assertEncryptionConfigured, /32 characters/);
  process.env.ENCRYPTION_KEY = PUBLIC_KEY;
  assert.throws(assertEncryptionConfigured, /published/);
  assert.throws(() => encrypt('x'));
  for (const key of [KEY_A, KEY_B]) {
    process.env.ENCRYPTION_KEY = key;
    assert.doesNotThrow(assertEncryptionConfigured);
  }
});

test('round-trips, and detects tampering', () => {
  process.env.ENCRYPTION_KEY = KEY_B;
  const sealed = encrypt('mongodb://user:pässword@host');
  assert.equal(decrypt(sealed), 'mongodb://user:pässword@host');
  const last = sealed.at(-1) === '0' ? '1' : '0';
  assert.throws(() => decrypt(sealed.slice(0, -1) + last));
});

test('values written with the old built-in key stay readable and can be migrated', () => {
  const old = encrypt('secret'); // no key set: the development fallback
  process.env.NODE_ENV = 'production';
  process.env.ENCRYPTION_KEY = KEY_A;
  assert.equal(decrypt(old), 'secret');
  const migrated = reencrypt(old);
  assert.ok(migrated && migrated !== old);
  assert.equal(decrypt(migrated), 'secret');
  assert.equal(reencrypt(migrated), null);
});

test('rotation reads the previous key, and an unknown key fails', () => {
  process.env.ENCRYPTION_KEY = KEY_A;
  const old = encrypt('secret');
  process.env.ENCRYPTION_KEY = KEY_B;
  assert.throws(() => decrypt(old));
  process.env.ENCRYPTION_KEY_PREVIOUS = KEY_A;
  assert.equal(decrypt(old), 'secret');
});

test('an undeclared environment is treated as production', () => {
  delete process.env.NODE_ENV;
  assert.throws(assertEncryptionConfigured, /not set/);
  assert.throws(() => encrypt('x'));
});
