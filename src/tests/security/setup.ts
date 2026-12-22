// Imported first by every suite: these modules read the environment on load.
process.env.RESEND_API_KEY ||= 're_test';
delete process.env.MONGO_URI;
delete process.env.REDIS_QUEUE_URL;

/** Stands in for a mongoose query: awaitable, with chainable modifiers. */
export const query = <T>(value: T): any => {
  const chain: any = { then: (ok: any, fail: any) => Promise.resolve(value).then(ok, fail) };
  for (const name of ['select', 'lean', 'sort', 'limit']) chain[name] = () => chain;
  return chain;
};
