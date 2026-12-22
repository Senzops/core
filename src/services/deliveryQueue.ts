/**
 * Runs slow deliveries (alert notifications) beside the job that caused them, so a
 * customer's unresponsive webhook delays neither that job nor anyone else's.
 *
 * - Each owner has their own slots, so owners cannot hold each other up.
 * - Deliveries that share a key run one at a time and in order: "resolved" never
 *   overtakes "firing". This holds within one worker process.
 *
 * In memory only, like the inline delivery it replaces: a crash loses what is
 * still running, and `drainDeliveries` covers a normal shutdown.
 */
const SLOTS_PER_OWNER = 5;

interface Delivery { key: string; run: () => Promise<void> }
interface Lane { running: Set<string>; waiting: Delivery[] }

const lanes = new Map<string, Lane>();
const inFlight = new Set<Promise<void>>();

const pump = (ownerId: string, lane: Lane): void => {
  while (lane.running.size < SLOTS_PER_OWNER) {
    const next = lane.waiting.findIndex((delivery) => !lane.running.has(delivery.key));
    if (next < 0) break;
    const [{ key, run }] = lane.waiting.splice(next, 1);
    lane.running.add(key);
    const done = Promise.resolve().then(run).catch(() => { /* `run` reports its own failures */ }).then(() => {
      inFlight.delete(done);
      lane.running.delete(key);
      pump(ownerId, lane);
    });
    inFlight.add(done);
  }
  if (lane.running.size === 0) lanes.delete(ownerId);
};

export const enqueueDelivery = (ownerId: string, key: string, run: () => Promise<void>): void => {
  const lane = lanes.get(ownerId) ?? { running: new Set<string>(), waiting: [] };
  lanes.set(ownerId, lane);
  lane.waiting.push({ key, run });
  pump(ownerId, lane);
};

/** True while a delivery with this key is running or waiting. */
export const hasPendingDelivery = (ownerId: string, key: string): boolean => {
  const lane = lanes.get(ownerId);
  return !!lane && (lane.running.has(key) || lane.waiting.some((delivery) => delivery.key === key));
};

/** Waits for outstanding deliveries, for at most `timeoutMs`. */
export const drainDeliveries = async (timeoutMs: number): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (inFlight.size > 0 && Date.now() < deadline) {
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<void>((resolve) => { timer = setTimeout(resolve, deadline - Date.now()); });
    await Promise.race([...inFlight, expired]);
    clearTimeout(timer);
  }
};
