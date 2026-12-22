import './setup';
import test from 'node:test';
import mongoose from 'mongoose';
import assert from 'node:assert/strict';
import { TelemetrySchema } from '../../utils/validation';
import { TaskService } from '../../models/Task';
import { QueueSource } from '../../models/Queue';

const metrics = (latencyMs: unknown) => ({
  os: { platform: 'linux', distro: 'x', hostname: 'h' }, cpu: { usagePercent: 1, cores: 1 },
  memory: { total: 1, used: 1, usagePercent: 1 }, network: { bytesRecvSec: 0, bytesSentSec: 0, latencyMs },
  nginx: null, traefik: null, uptimeSeconds: 1, timestamp: 'now',
});

test('a failed ping (null latency) no longer rejects the whole metrics payload', () => {
  assert.equal(TelemetrySchema.parse(metrics(null)).network.latencyMs, undefined);
  assert.equal(TelemetrySchema.parse(metrics(undefined)).network.latencyMs, undefined);
  assert.equal(TelemetrySchema.parse(metrics(12)).network.latencyMs, 12);
  assert.throws(() => TelemetrySchema.parse(metrics('12')));
});

test('ingest keys are never selected by default', () => {
  for (const model of [TaskService, QueueSource] as mongoose.Model<any>[]) {
    assert.equal(model.schema.paths['apiKey'].options.select, false, model.modelName);
  }
});
