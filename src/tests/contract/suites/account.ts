// People, workspaces and money.
import { BUSINESS, PRO, subscription, type Client } from '../client';
import { makeApm, makeVps } from '../data';

export const session = async (t: Client) => {
  const newcomer = { uid: 'newcomer-session' };
  await t.post('/api/user/sync', {}, { as: newcomer, expect: 403 });
  await t.get('/api/auth/otp/status', { as: newcomer });
  await t.get('/api/vps/list', { as: newcomer, expect: 403 });
  await t.post('/api/auth/otp/send', {}, { as: newcomer });
  await t.post('/api/auth/otp/send', {}, { as: newcomer });
  await t.get('/api/auth/otp/status', { as: newcomer });
  await t.post('/api/auth/otp/verify', { code: 'abc' }, { as: newcomer, expect: 400 });
  const code = t.emailedCode('newcomer-session@example.com')!;
  await t.post('/api/auth/otp/verify', { code: code === '111111' ? '222222' : '111111' }, { as: newcomer, expect: 401 });
  await t.post('/api/auth/otp/verify', { code }, { as: newcomer });
  await t.get('/api/auth/session', { as: newcomer });
  await t.post('/api/user/sync', {}, { as: newcomer });
  await t.get('/api/vps/list', { as: newcomer });
  await t.post('/api/auth/revoke-sessions', {}, { as: newcomer });
  await t.get('/api/vps/list', { as: 'none', expect: 401 });
  await t.get('/api/vps/list', { as: 'none', headers: { authorization: 'Bearer wrong' }, expect: 403 });
  await t.get('/api/vps/list', { as: 'none', headers: { 'x-demo-mode': 'true' } });
  await t.post('/api/vps/register', { name: 'x' }, { as: 'none', headers: { 'x-demo-mode': 'true' }, expect: 403 });

  await makeVps(t);
  await t.send('DELETE', '/api/user/account', { body: { confirmEmail: 'wrong@example.com' }, expect: 400 });
  await t.send('DELETE', '/api/user/account', { body: { confirmEmail: `${t.owner}@example.com` } });
};

export const organization = async (t: Client) => {
  const email = (name: string) => `${name}-organization@example.com`;
  const carol = { uid: 'carol-organization', email: email('carol') };
  const dave = { uid: 'dave-organization', email: email('dave') };
  await t.signIn(carol.uid, carol.email);
  await t.signIn(dave.uid, dave.email);

  const { organization: org } = await t.post('/api/org', { name: 'alice team', slug: 'alice-team' });
  await t.post('/api/org', { name: 'other', slug: 'alice-team' }, { as: 'outsider', expect: 409 });
  await t.put(`/api/org/${org._id}`, { name: 'alice team 2' });
  await t.get('/api/org');
  await t.get(`/api/org/${org._id}`);

  const invite = async (to: string, role: string) => {
    await t.post(`/api/org/${org._id}/invitations`, { email: to, role });
    const mail = t.stack.outgoing.filter(({ url, body }) => url === '/emails' && [body.to].flat().includes(to)).pop();
    return t.label(mail!.body.html.match(/token=([\w-]+)/)[1], 'token');
  };
  const token = await invite(carol.email, 'admin');
  await t.get(`/api/org/${org._id}/invitations`);
  await t.get(`/api/org/invitations/details?token=${token}`, { as: 'none' });
  await t.get('/api/org/invitations/details?token=wrong', { as: 'none', expect: 404 });
  await t.post('/api/org/invitations/accept', { token }, { as: 'outsider', expect: 403 });
  await t.post('/api/org/invitations/accept', { token }, { as: carol });
  await t.post('/api/org/invitations/accept', { token: await invite(dave.email, 'viewer') }, { as: dave });
  await invite(email('erin'), 'member');
  const { invitations } = await t.get(`/api/org/${org._id}/invitations`);
  await t.delete(`/api/org/${org._id}/invitations/${invitations[0]._id}`);

  // Payment, because telemetry needs a plan that allows organizations
  const headers = { 'x-org-id': org._id };
  const { vpsId } = await t.post('/api/vps/register', { name: 'alice shared server' }, { headers });
  await t.get('/api/vps/list', { headers, as: carol });
  await t.get('/api/vps/list', { headers, as: 'outsider', expect: 403 });
  await t.put(`/api/vps/${vpsId}`, { name: 'x' }, { headers, as: dave, expect: 403 });

  const { members } = await t.get(`/api/org/${org._id}/members`);
  const member = (uid: string) => members.find(({ userId }: any) => userId === uid)._id;
  await t.put(`/api/org/${org._id}/members/${member(dave.uid)}`, { role: 'member' });
  await t.put(`/api/org/${org._id}/members/${member(carol.uid)}`, { role: 'viewer' }, { as: dave, expect: 403 });
  await t.delete(`/api/org/${org._id}/members/${member(dave.uid)}`);
  await t.send('DELETE', `/api/org/${org._id}`, { body: { confirmSlug: 'wrong' }, expect: 400 });
  await t.post(`/api/org/${org._id}/members/${member(carol.uid)}/transfer`);
  await t.send('DELETE', `/api/org/${org._id}`, { body: { confirmSlug: 'alice-team', slug: 'alice-team' }, as: carol });
};

export const billing = async (t: Client) => {
  const paid = (productId: string) => subscription(t.owner, productId);
  await t.get('/api/billing/plans', { as: 'none' });
  const { apiKey } = await makeApm(t);
  await t.get('/api/billing/storage-stats', { until: ({ totalBytes }) => totalBytes !== 0 });
  // The server saves the usage every 10 seconds
  await t.get('/api/billing/subscription', { until: (body) => /"currentMonthBytes":[1-9]/.test(JSON.stringify(body)) });
  await t.post('/api/billing/cancel', {}, { expect: 400 });
  await t.post('/api/billing/checkout-session', { productId: PRO });
  await t.payment('subscription.active', paid(PRO));
  await t.payment('subscription.active', paid(PRO), { headers: { 'webhook-id': 'x', 'webhook-timestamp': '1', 'webhook-signature': 'v1,x' }, expect: 401 });
  await t.payment('payment.succeeded', { payment_id: 'payment-1', total_amount: 1900, currency: 'USD', invoice_url: 'https://pay.example.com/1', created_at: '2026-03-01T00:00:00Z', metadata: { ownerId: t.owner } });
  await t.get('/api/billing/subscription');
  await t.post('/api/billing/checkout-session', { productId: PRO }, { expect: 409 });
  await t.post('/api/billing/change-plan', { productId: BUSINESS });
  await t.payment('subscription.updated', paid(BUSINESS));
  await t.get('/api/billing/subscription');
  await t.get('/api/billing/transactions');
  await t.get('/api/billing/transactions/payment-1/receipt');
  await t.post('/api/billing/cancel');
  await t.payment('subscription.renewed', paid(BUSINESS));
  await t.payment('subscription.on_hold', paid(BUSINESS));
  await t.get('/api/billing/subscription');
  await t.payment('payment.refunded', { payment_id: 'payment-1', metadata: { ownerId: t.owner } });
  await t.payment('dispute.created', { payment_id: 'payment-1', metadata: { ownerId: t.owner } });
  await t.payment('dispute.won', { payment_id: 'payment-1', metadata: { ownerId: t.owner } });
  await t.get('/api/billing/transactions');
  await t.payment('subscription.cancelled', { ...paid(BUSINESS), status: 'cancelled' });
  await t.get('/api/billing/subscription');
  await t.post('/api/ingest/apm', [], { as: 'none', headers: { 'x-service-api-key': apiKey }, expect: 402 });
};

export const conversations = async (t: Client) => {
  const messages = [{ role: 'user', content: 'What broke?' }, { role: 'assistant', content: 'The disk is full', provider: 'gemini', model: 'test', trace: { steps: 1 } }];
  const { conversation } = await t.post('/api/ai/conversations', { title: 'alice question', provider: 'gemini', model: 'test', messages });
  const path = `/api/ai/conversations/${conversation._id}`;
  await t.get('/api/ai/conversations?limit=10&offset=0');
  await t.get(path);
  await t.patch(path, { title: 'alice question 2' });
  await t.post(`${path}/messages`, { messages: [{ role: 'user', content: 'Thanks' }] });
  await t.post(`${path}/messages`, { messages: [{ role: 'system', content: 'x' }] }, { expect: 500 });
  await t.delete(path);
};

