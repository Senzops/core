// ============================================================================
// MQL Guard — the single validator for every user-authored MongoDB pipeline
// (dashboard widgets, live preview, alert conditions).
// ----------------------------------------------------------------------------
// The tenant filter is prepended by the server, but it only constrains the
// FIRST collection a pipeline reads. A stage that opens another collection
// ($lookup, $unionWith, $graphLookup) starts from that collection unfiltered and
// would expose other tenants' documents, so a deny-list is one forgotten
// operator away from a cross-tenant leak. This is an ALLOW-list: anything not
// named below is rejected, including operators added by future MongoDB versions.
// ============================================================================

/** Stages that only transform the documents already in the pipeline. */
const ALLOWED_STAGES = new Set([
  '$match', '$group', '$project', '$sort', '$limit', '$skip', '$unwind',
  '$addFields', '$set', '$unset', '$count', '$sortByCount', '$bucket',
  '$bucketAuto', '$replaceRoot', '$replaceWith', '$facet', '$sample',
  '$setWindowFields', '$densify', '$fill',
]);

/** Query, expression and accumulator operators with no side effects or I/O. */
const ALLOWED_OPERATORS = new Set([
  // Query predicates
  '$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$and', '$or',
  '$nor', '$not', '$exists', '$type', '$regex', '$options', '$mod', '$all',
  '$elemMatch', '$size', '$expr',
  '$bitsAllSet', '$bitsAnySet', '$bitsAllClear', '$bitsAnyClear',
  // Arithmetic
  '$abs', '$add', '$ceil', '$divide', '$exp', '$floor', '$ln', '$log', '$log10',
  '$multiply', '$pow', '$round', '$sqrt', '$subtract', '$trunc',
  '$sin', '$cos', '$tan', '$asin', '$acos', '$atan', '$atan2',
  '$degreesToRadians', '$radiansToDegrees', '$rand',
  // Conditional / variables
  '$cond', '$ifNull', '$switch', '$let', '$literal', '$cmp',
  // Arrays, sets and objects
  '$arrayElemAt', '$arrayToObject', '$concatArrays', '$filter', '$indexOfArray',
  '$isArray', '$map', '$objectToArray', '$range', '$reduce', '$reverseArray',
  '$slice', '$sortArray', '$zip', '$mergeObjects', '$getField', '$setField',
  '$unsetField', '$allElementsTrue', '$anyElementTrue', '$setDifference',
  '$setEquals', '$setIntersection', '$setIsSubset', '$setUnion',
  // Strings
  '$concat', '$indexOfBytes', '$indexOfCP', '$ltrim', '$rtrim', '$trim',
  '$regexFind', '$regexFindAll', '$regexMatch', '$replaceOne', '$replaceAll',
  '$split', '$strLenBytes', '$strLenCP', '$strcasecmp', '$substr',
  '$substrBytes', '$substrCP', '$toLower', '$toUpper',
  // Types
  '$convert', '$isNumber', '$toBool', '$toDate', '$toDecimal', '$toDouble',
  '$toInt', '$toLong', '$toObjectId', '$toString',
  // Dates
  '$dateAdd', '$dateDiff', '$dateFromParts', '$dateFromString', '$dateSubtract',
  '$dateToParts', '$dateToString', '$dateTrunc', '$dayOfMonth', '$dayOfWeek',
  '$dayOfYear', '$hour', '$isoDayOfWeek', '$isoWeek', '$isoWeekYear',
  '$millisecond', '$minute', '$month', '$second', '$week', '$year',
  // Accumulators and window functions
  '$sum', '$avg', '$min', '$max', '$first', '$last', '$firstN', '$lastN',
  '$minN', '$maxN', '$top', '$topN', '$bottom', '$bottomN', '$push',
  '$addToSet', '$median', '$percentile', '$stdDevPop', '$stdDevSamp',
  '$covariancePop', '$covarianceSamp', '$denseRank', '$rank',
  '$documentNumber', '$derivative', '$integral', '$expMovingAvg',
  '$linearFill', '$locf', '$shift',
]);

/**
 * Fields removed from the joined `service` document before a user pipeline runs.
 * A monitor's headers and body hold the credentials it sends.
 */
export const HIDDEN_SERVICE_FIELDS = [
  'service.apiKey', 'service.encryptedConfig', 'service.encryptedUri',
  'service.encryptedServiceAccount', 'service.connectionMeta',
  'service.headers', 'service.body',
  'service.leasedBy', 'service.leaseExpiresAt',
];

export class UnsafeQueryError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeQueryError';
  }
}

const assertOperators = (node: unknown): void => {
  if (Array.isArray(node)) {
    node.forEach(assertOperators);
    return;
  }
  if (node === null || typeof node !== 'object') return;

  for (const [key, value] of Object.entries(node)) {
    if (key === '$facet') {
      // Sub-pipelines: every entry must itself be a valid pipeline.
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new UnsafeQueryError('$facet must be an object of pipelines');
      }
      Object.values(value).forEach(assertPipeline);
      continue;
    }
    if (key.startsWith('$') && !ALLOWED_OPERATORS.has(key) && !ALLOWED_STAGES.has(key)) {
      throw new UnsafeQueryError(`Unsafe operators detected in query: ${key}`);
    }
    assertOperators(value);
  }
};

const assertPipeline = (pipeline: unknown): void => {
  if (!Array.isArray(pipeline)) {
    throw new UnsafeQueryError('A pipeline must be an array of stages');
  }
  for (const stage of pipeline) {
    const keys = stage !== null && typeof stage === 'object' && !Array.isArray(stage)
      ? Object.keys(stage) : [];
    if (keys.length !== 1) {
      throw new UnsafeQueryError('Each pipeline stage must be an object with exactly one field');
    }
    if (!ALLOWED_STAGES.has(keys[0])) {
      throw new UnsafeQueryError(`Pipeline stage not allowed: ${keys[0]}`);
    }
    assertOperators(stage);
  }
};

/**
 * Validates a user query (pipeline array or plain filter object) and returns it
 * unchanged. Throws UnsafeQueryError for anything outside the allow-list.
 */
export const sanitizeMql = (userQuery: any): any => {
  if (userQuery === undefined || userQuery === null || userQuery === '') return {};
  if (Array.isArray(userQuery)) {
    assertPipeline(userQuery);
  } else if (typeof userQuery === 'object') {
    assertOperators(userQuery);
  } else {
    throw new UnsafeQueryError('Query must be a pipeline array or a filter object');
  }
  return userQuery;
};
