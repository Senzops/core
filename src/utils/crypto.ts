import crypto from 'crypto';
import { logger } from './logger';

// ============================================================================
// Encryption of customer credentials at rest (AES-256-GCM)
// ----------------------------------------------------------------------------
// ENCRYPTION_KEY            required in production; 32 characters or 64 hex digits
// ENCRYPTION_KEY_PREVIOUS   optional; still accepted for DECRYPTION while rotating
//
// Earlier releases silently fell back to a key committed to this repository when
// ENCRYPTION_KEY was unset. That key must be treated as public. It is kept only
// so that values written with it stay readable until they are re-encrypted:
//   node dist/scripts/reencryptSecrets.js [--apply]
//
// Keys are read lazily: in development dotenv runs after this module is loaded.
// ============================================================================
const LEGACY_PUBLIC_KEY = Buffer.from('vOVH6sdmpNWjRRIqCc7rdxs01lwHzfr3');
const ALGORITHM = 'aes-256-gcm';

// Anything not declared a development machine is treated as production.
const isProduction = () => !['development', 'test'].includes(process.env.NODE_ENV ?? '');

const parseKey = (name: string): Buffer | null => {
  const raw = process.env[name];
  if (!raw) return null;
  if (Buffer.byteLength(raw) === 32) return Buffer.from(raw);
  if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  throw new Error(`${name} must be exactly 32 characters, or 64 hexadecimal digits`);
};

let warnedAboutDevKey = false;

const getCurrentKey = (): Buffer => {
  const key = parseKey('ENCRYPTION_KEY');
  if (key) {
    if (isProduction() && key.equals(LEGACY_PUBLIC_KEY)) {
      throw new Error('ENCRYPTION_KEY is set to the key published in the source code. Generate a new one.');
    }
    return key;
  }
  if (isProduction()) {
    throw new Error('ENCRYPTION_KEY is not set. Generate one with: openssl rand -hex 32 (for local work only, NODE_ENV=development also works)');
  }
  if (!warnedAboutDevKey) {
    warnedAboutDevKey = true;
    logger.warn('[Crypto] ENCRYPTION_KEY is not set; using the insecure development key.');
  }
  return LEGACY_PUBLIC_KEY;
};

/** Throws when encryption is misconfigured. Call once at process start. */
export const assertEncryptionConfigured = (): void => {
  getCurrentKey();
  parseKey('ENCRYPTION_KEY_PREVIOUS');
};

const decryptWith = (key: Buffer, encryptedText: string): string => {
  const parts = encryptedText.split(':');
  if (parts.length !== 3) throw new Error('Invalid encrypted text format');

  const [iv, authTag, encrypted] = parts;
  const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(iv, 'hex'), { authTagLength: 16 });
  decipher.setAuthTag(Buffer.from(authTag, 'hex'));
  return decipher.update(encrypted, 'hex', 'utf8') + decipher.final('utf8');
};

export const encrypt = (text: string): string => {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv(ALGORITHM, getCurrentKey(), iv);

  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');

  // Return format: iv:authTag:encryptedData
  return `${iv.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${encrypted}`;
};

const decryptDetailed = (encryptedText: string): { text: string; isCurrent: boolean } => {
  let currentKeyError: unknown;
  try {
    return { text: decryptWith(getCurrentKey(), encryptedText), isCurrent: true };
  } catch (err) {
    currentKeyError = err;
  }

  // GCM authenticates the ciphertext, so a wrong key always fails; it can never
  // return garbage.
  for (const key of [parseKey('ENCRYPTION_KEY_PREVIOUS'), LEGACY_PUBLIC_KEY]) {
    if (!key) continue;
    try {
      return { text: decryptWith(key, encryptedText), isCurrent: false };
    } catch { /* try the next key */ }
  }
  throw currentKeyError;
};

export const decrypt = (encryptedText: string): string => decryptDetailed(encryptedText).text;

/**
 * Re-encrypts a value under the current key. Returns null when it already is,
 * and throws when no known key can read it.
 */
export const reencrypt = (encryptedText: string): string | null => {
  const { text, isCurrent } = decryptDetailed(encryptedText);
  return isCurrent ? null : encrypt(text);
};
