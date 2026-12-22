import crypto from 'crypto';
import { SystemLock } from '../models/Task';

// A sweep that is slow (an unresponsive webhook) keeps its lock by renewing it; one
// that hangs stops renewing after this long, so the job cannot be blocked forever.
const MAX_RENEWAL_MS = 10 * 60 * 1000;

export interface AcquiredLock {
  release: () => Promise<void>;
}

/**
 * Takes a cluster-wide lock, or returns null when another holder has it.
 *
 * The filter only matches an EXPIRED lock. While someone holds it, nothing
 * matches, the upsert tries to insert a second document and the unique index on
 * lockName rejects it (E11000), which is the "busy" signal. Matching on lockName
 * alone would take over a live lock and exclude nobody.
 *
 * The lock is renewed while held; a crashed holder is recovered after `ttlMs`. The TTL index on expiresAt is only
 * garbage collection; correctness does not depend on when it runs.
 */
export const acquireSystemLock = async (
  lockName: string,
  holder: string,
  ttlMs: number,
): Promise<AcquiredLock | null> => {
  const now = new Date();
  // Unique per acquisition: a sweep that outlived its TTL must not release the
  // lock that a later sweep in the same process has since taken.
  const lockedBy = `${holder}:${crypto.randomUUID()}`;

  try {
    await SystemLock.findOneAndUpdate(
      { lockName, expiresAt: { $lte: now } },
      { $set: { lockedAt: now, lockedBy, expiresAt: new Date(now.getTime() + ttlMs) } },
      { upsert: true, new: true },
    );
  } catch (err: any) {
    if (err?.code === 11000) return null;
    throw err;
  }

  const renewal = setInterval(() => {
    if (Date.now() - now.getTime() > MAX_RENEWAL_MS) return clearInterval(renewal);
    SystemLock.updateOne({ lockName, lockedBy }, { $set: { expiresAt: new Date(Date.now() + ttlMs) } })
      .catch(() => { /* the next tick retries; otherwise the lock expires */ });
  }, Math.max(ttlMs / 3, 1000));
  renewal.unref();

  return {
    release: async () => {
      clearInterval(renewal);
      // Best effort: an unreleased lock expires on its own.
      await SystemLock.deleteOne({ lockName, lockedBy }).catch(() => { });
    },
  };
};
