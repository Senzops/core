import './setup';
import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeMql, UnsafeQueryError } from '../../utils/mqlGuard';

const rejected: Record<string, any> = {
  '$lookup': [{ $lookup: { from: 'users', pipeline: [], as: 'x' } }],
  '$unionWith': [{ $unionWith: 'databaseservices' }],
  '$graphLookup': [{ $graphLookup: { from: 'vps', startWith: '$a', connectFromField: 'a', connectToField: 'b', as: 'x' } }],
  '$lookup inside $facet': [{ $facet: { a: [{ $lookup: { from: 'users', as: 'x' } }] } }],
  '$unionWith inside nested $facet value': [{ $facet: { a: [{ $match: {} }, { $unionWith: { coll: 'users' } }] } }],
  '$facet with a non-pipeline': [{ $facet: { a: { $lookup: {} } } }],
  '$out': [{ $out: 'users' }],
  '$merge': [{ $merge: { into: 'users' } }],
  '$where in a filter': { $where: 'sleep(1000)' },
  '$function': [{ $addFields: { x: { $function: { body: 'f', args: [], lang: 'js' } } } }],
  '$accumulator': [{ $group: { _id: null, x: { $accumulator: {} } } }],
  'server introspection': [{ $currentOp: {} }],
  'collection stats': [{ $collStats: {} }],
  'an unknown future stage': [{ $notYetInvented: {} }],
  'an operator used as a stage': [{ $sum: 1 }],
  'a stage with two fields': [{ $match: {}, $lookup: {} }],
  'an empty stage': [{}],
  'a non-object stage': ['$match'],
  'a string query': '{"$where":"1"}',
};

for (const [name, query] of Object.entries(rejected)) {
  test(`rejects ${name}`, () => assert.throws(() => sanitizeMql(query), UnsafeQueryError));
}

const accepted: Record<string, any> = {
  'time series by minute': [
    { $match: { status: { $gte: 500 }, $or: [{ route: { $regex: '^/api', $options: 'i' } }, { method: { $in: ['GET'] } }] } },
    { $group: { _id: { $dateToString: { format: '%Y-%m-%d %H:%M', date: '$timestamp' } }, n: { $sum: { $cond: [{ $gte: ['$status', 500] }, 1, 0] } } } },
    { $project: { time: '$_id', n: { $round: ['$n', 2] }, _id: 0 } },
    { $sort: { time: 1 } },
    { $limit: 100 },
  ],
  '$facet of allowed stages': [{ $facet: { a: [{ $count: 'n' }], b: [{ $sortByCount: '$status' }] } }],
  '$expr in a filter': { $expr: { $gt: ['$a', '$b'] } },
  'percentiles': [{ $group: { _id: null, p: { $percentile: { input: '$duration', p: [0.99], method: 'approximate' } } } }],
  'a plain filter': { level: 'error' },
};

for (const [name, query] of Object.entries(accepted)) {
  test(`accepts ${name}`, () => assert.equal(sanitizeMql(query), query));
}

test('treats a missing query as an empty filter', () => {
  for (const empty of [undefined, null, '']) assert.deepEqual(sanitizeMql(empty), {});
});
