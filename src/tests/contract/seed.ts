// Data that only the worker's cron jobs write. The jobs need real databases,
// websites and Firebase projects, so their results are stored directly.
import mongoose from 'mongoose';
import path from 'path';
import { ago } from './client';
import { ROOT, type Stack } from './stack';

const model = (file: string) => require(path.join(ROOT, 'src/models', file));

export const connect = async (stack: Stack) => {
  await (require(path.join(ROOT, 'node_modules/mongoose')) as typeof mongoose).connect(stack.mongoUri, { autoIndex: false });
};

const at = (minutes: number) => new Date(ago(minutes));
const later = new Date(Date.parse(ago(0)) + 30 * 86_400_000);
const MINUTES = [50, 40, 30];

export const seedUptime = async (monitorId: string, ownerId: string) => {
  const { Monitor, MonitorRun, MonitorIncident } = model('Monitor');
  await Monitor.collection.updateOne({ _id: new Monitor({ _id: monitorId })._id }, { $set: {
    status: 'down', lastCheck: at(30), nextCheck: at(25), lastDownAt: at(30),
    ssl: { valid: true, issuer: 'Test CA', subject: 'alice.example.com', validFrom: at(9000), validTo: later, daysRemaining: 30, protocol: 'TLSv1.3', lastCheckedAt: at(30), error: null },
    domain: { registeredDomain: 'example.com', registrar: 'Test', expiresAt: later, registeredAt: at(90000), daysRemaining: 30, nameServers: ['ns1.example.com'], status: ['active'], lastCheckedAt: at(30), error: null },
  } });
  await MonitorRun.collection.insertMany(MINUTES.map((minutes, i) => ({ monitorId: new MonitorRun({ monitorId }).monitorId, status: i === 2 ? 'down' : 'up', latency: 100 + i * 50, statusCode: i === 2 ? 503 : 200, createdAt: at(minutes), updatedAt: at(minutes), expiresAt: later })));
  await MonitorIncident.collection.insertMany([
    { monitorId: new MonitorRun({ monitorId }).monitorId, ownerId, startedAt: at(150), resolvedAt: at(140), duration: 600_000, cause: 'timeout', statusCode: 0, createdAt: at(150), updatedAt: at(140), expiresAt: later },
    { monitorId: new MonitorRun({ monitorId }).monitorId, ownerId, startedAt: at(30), resolvedAt: null, duration: null, cause: 'down', statusCode: 503, createdAt: at(30), updatedAt: at(30), expiresAt: later },
  ]);
};

export const seedDatabase = async (dbId: string) => {
  const { DatabaseService, DbMetric, DbCollectionStat } = model('Database');
  const { DbQueryStat, DbSlowOp } = model('DbQueryInsight');
  const { DbIndexStat } = model('DbIndexStat');
  await DatabaseService.findByIdAndUpdate(dbId, {
    status: 'online', lastCheck: at(30), version: '7.0', instance: { role: 'primary', maxConnections: 800, storageEngine: 'wiredTiger', readOnly: false },
    topology: { kind: 'replicaSet', isReplica: false, members: [{ name: 'db-1', role: 'primary', state: 'PRIMARY', healthy: true, lagMs: 0, lagBytes: 0, self: true }] }, topologyCheckedAt: at(30),
  }, { timestamps: false });
  await DbMetric.insertMany(MINUTES.map((minutes, i) => ({
    dbId, timestamp: at(minutes), expiresAt: later, throughput: { read: 10 + i, write: 5, total: 15 + i },
    latency: { read: { avg: 2 + i, max: 20 }, write: { avg: 3, max: 30 }, ping: 1 }, uptimeSeconds: 86_400, connections: { current: 20, available: 780, totalCreated: 100 },
    memory: { resident: 500, virtual: 1500, mapped: 0 }, network: { bytesIn: 1000, bytesOut: 5000, numRequests: 50 }, ops: { insert: 1, query: 10, update: 3, delete: 1, command: 20 },
    scans: { collectionScans: 2, indexScans: 30 }, storage: { dataSize: 100, indexSize: 20, storageSize: 80, objects: 5000 }, locks: { activeReaders: 1, activeWriters: 0, queuedReaders: 0, queuedWriters: 0 },
    mongo: { cacheUsedMb: 200, cacheDirtyMb: 5, cacheMaxMb: 1000, cacheUsedPercent: 20, scanRatio: 1.5, ticketsAvailableRead: 128, ticketsAvailableWrite: 128, docsExaminedRate: 30, docsReturnedRate: 20 },
  })));
  await DbCollectionStat.create({ dbId, lastCheck: at(30), collections: [{ name: 'alice-orders', count: 5000, size: 100, storageSize: 80, indexSize: 20 }] });
  await DbQueryStat.insertMany(MINUTES.map((minutes, i) => ({
    dbId, timestamp: at(minutes), expiresAt: later, digestHash: 'digest-1', queryText: '{"find":"alice-orders","filter":{"status":"?"}}', namespace: 'shop.alice-orders', operation: 'select',
    executions: 10, totalTimeMs: 2000 + i, meanTimeMs: 200, maxTimeMs: 900, p95TimeMs: 600, rowsReturned: 10, rowsExamined: 5000, examinedPerReturned: 500, planSummary: 'COLLSCAN',
  })));
  await DbSlowOp.create({ dbId, timestamp: at(35), expiresAt: later, durationMs: 900, operation: 'select', namespace: 'shop.alice-orders', queryText: '{"find":"alice-orders"}', digestHash: 'digest-1', planSummary: 'COLLSCAN', docsExamined: 5000, docsReturned: 10, keysExamined: 0, source: 'profiler' });
  await DbIndexStat.create({ dbId, collectedAt: at(30), serverUptimeSeconds: 8_640_000, totalIndexes: 2, totalSizeBytes: 3000, unusedSizeBytes: 2000, indexes: [
    { namespace: 'shop.alice-orders', name: '_id_', definition: '{"_id":1}', keys: ['_id'], unique: true, primary: true, sizeBytes: 1000, scans: 50 },
    { namespace: 'shop.alice-orders', name: 'old_1', definition: '{"old":1}', keys: ['old'], sizeBytes: 2000, scans: 0, flags: ['unused'] },
  ] });
};

export const seedFirebase = async (serviceId: string) => {
  const { FirebaseService, FirebaseMetric, FirebaseAuthSnapshot } = model('Firebase');
  await FirebaseService.findByIdAndUpdate(serviceId, { status: 'online', lastCheck: at(30) }, { timestamps: false });
  await FirebaseMetric.insertMany(MINUTES.map((minutes, i) => ({ serviceId, timestamp: at(minutes), expiresAt: later, auth: { totalUsers: 100 + i, activeUsersDaily: 20, activeUsersMonthly: 60, newSignups24h: 3, emailVerifiedCount: 80 }, providers: { password: 70, google: 30 + i } })));
  await FirebaseAuthSnapshot.create({ serviceId, lastCheck: at(30), recentUsers: [{ uid: 'user-1', email: 'customer@alice.example.com', displayName: 'Customer', createdAt: at(5000), lastSignIn: at(40), providers: ['password'], mfaEnabled: false, disabled: false, emailVerified: true }] });
};

export const seedQueueRollups = async (sourceId: string) => {
  const { QueueRollup } = model('Queue');
  await QueueRollup.insertMany([24 * 60, 25 * 60].map((minutes) => ({ sourceId, queueName: 'alice-emails', timestamp: at(minutes + 30), expiresAt: later, pendingAvg: 4, pendingMax: 9, activeAvg: 1, samples: 60, consumerCountAvg: 2, consumerCountMin: 1, completedRateAvg: 1 })));
};

export const seedIncident = async (ownerId: string, policyId: string, conditionId: string, incidentNumber: number) => {
  const { AlertIncident } = model('Alert');
  const incident = await AlertIncident.create({
    ownerId, policyId, conditionId, incidentNumber, title: `alice incident ${incidentNumber}`, severity: 'high', status: 'open', triggerValue: 12, labels: ['shop'], openedAt: at(30 + incidentNumber),
    timeline: [{ type: 'fired', message: 'Threshold crossed', timestamp: at(30 + incidentNumber) }],
    ...(incidentNumber === 1 && { aiAnalysis: { status: 'completed', summary: 'Out of memory', findings: { rootCause: 'A leak', affectedServices: ['alice api'], correlatedEvents: [], recommendedActions: ['Restart'] }, confidence: 'high', toolCallsUsed: 2, tokensUsed: { input: 100, output: 20 }, model: 'test', analyzedAt: at(20), durationMs: 900 } }),
  });
  return String(incident._id);
};
