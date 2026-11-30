// Lyrsoft plans, paid with Lyrpay. Each workspace is on Free or a paid plan (lyrsoft/plans.js) until its
// paid-through date; owners and admins pay for a month or a year from their Lyrpay balance, and paying again
// before the end adds on. Nothing renews by itself: Lyrpay payments are approved by the customer each time.
//
//   GET  /workspaces/{ws}/billing                    { plan, plans, orders, lyrpayReady }
//   POST /workspaces/{ws}/billing/checkout           { plan, period: month|year } -> { url } on lyrpay.com
//   POST /workspaces/{ws}/billing/orders/{id}/check  asks Lyrpay about an order (after the customer comes back)
//   POST /public/lyrpay/callback                     Lyrpay's signed "payment.paid" callback
//
// Rows (lyrsoft-work table):
//   WS#<ws>        PLAN              { plan, period, paidThrough, updatedAt, lastOrder }
//   WS#<ws>        BILLORD#<id>      an order: plan, period, amountCents, status pending|paid|failed, paymentId
//   BILLORD#<id>   META              { wsId } so a callback finds its workspace
// A paid order by someone referred through a Lyr affiliate link earns that affiliate a commission in the
// shared lyr-affiliates table (affiliate-ledger.mjs, a copy of Lyrcloud's).
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { currentPlan, extendPaidThrough, FEATURE_NAMES, FEATURE_PLAN, featureAccess, PERIODS, paidPlan, planById, PLANS, priceCents } from '../../lyrsoft/plans.js';
import { recordSale } from './affiliate-ledger.mjs';
import * as lyrpay from './lyrpay.mjs';
import { ID_RE } from './model.mjs';

const SECRET = process.env.LYRPAY_SECRET_NAME || '';
let keysCache = null;
let keysAt = 0;
async function getKeys() {
  if (!SECRET) return null;
  if (keysCache && Date.now() - keysAt < 300_000) return keysCache;
  try {
    keysCache = JSON.parse((await new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: SECRET }))).SecretString);
  } catch (error) {
    if (error.name !== 'ResourceNotFoundException') console.error('lyrpay secret', error.name);
    keysCache = null;
  }
  keysAt = Date.now();
  return keysCache;
}

export function registerBillingRoutes(route, { db, HttpError, openWorkspace, now, newId, siteUrl, superAdminEmail = '', affiliates = {} }) {
  const { get, put, queryAll, update } = db;

  const orderOut = ({ PK, SK, ...o }) => o;
  async function manage(me, ws) {
    const { workspace, role } = await openWorkspace(me, ws);
    if (!['owner', 'admin'].includes(role)) throw new HttpError(403, 'Only workspace owners and admins can change the plan.');
    return workspace;
  }

  // Marks an order paid and moves the workspace's paid-through date on, once (conditional on "pending").
  async function applyPaid(order, payment) {
    if (lyrpay.paidCents(payment) !== order.amountCents || payment.currency !== 'USD') {
      console.error('Lyrpay amount mismatch', order.id, payment.amount, payment.currency);
      return false;
    }
    const at = now();
    try {
      await update({
        Key: { PK: `WS#${order.wsId}`, SK: `BILLORD#${order.id}` },
        UpdateExpression: 'SET #s = :paid, paidAt = :at, payer = :payer',
        ConditionExpression: '#s = :pending',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':paid': 'paid', ':pending': 'pending', ':at': at, ':payer': payment.customer || '' },
      });
    } catch (error) {
      if (error.name === 'ConditionalCheckFailedException') return true; // already applied
      throw error;
    }
    const row = await get(`WS#${order.wsId}`, 'PLAN');
    const active = currentPlan(row);
    // Switching plans starts the new one today; renewing the same plan adds on.
    const from = active.active && active.plan === order.plan ? active.paidThrough : null;
    await put({ ...(row || {}), PK: `WS#${order.wsId}`, SK: 'PLAN', plan: order.plan, period: order.period, paidThrough: extendPaidThrough(from, order.period), updatedAt: at, lastOrder: order.id });
    // The person who paid is the customer an affiliate may have referred (orders before this have no createdById).
    if (order.createdById) {
      await recordSale(affiliates.ddb, affiliates.table, {
        source: 'lyrsoft-plan', orderId: order.id, customerId: order.createdById, saleCents: order.amountCents, paidAt: at,
        description: `Lyrsoft ${planById(order.plan)?.name || order.plan} plan, ${order.period === 'year' ? '1 year' : '1 month'}`,
      });
    }
    return true;
  }

  async function checkOrder(order) {
    if (order.status !== 'pending' || !lyrpay.isLyrpay(order.paymentId)) return order;
    const keys = await getKeys();
    const payment = await lyrpay.getPayment(keys, order.paymentId);
    if (payment.status === 'paid') await applyPaid(order, payment);
    else if (['expired', 'cancelled', 'failed'].includes(payment.status)) {
      await update({ Key: { PK: `WS#${order.wsId}`, SK: `BILLORD#${order.id}` }, UpdateExpression: 'SET #s = :f', ConditionExpression: '#s = :p', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':f': 'failed', ':p': 'pending' } }).catch(() => {});
    }
    return get(`WS#${order.wsId}`, `BILLORD#${order.id}`);
  }

  // The workspace's plan and trial. The 14-day trial of paid tools starts the first time anyone looks at one.
  // Lyrsoft staff and the super admin's own workspaces are never locked.
  async function accessInfo(me, ws, workspace) {
    let row = await get(`WS#${ws}`, 'PLAN');
    if (!row?.trialStartedAt) {
      const at = now();
      await update({ Key: { PK: `WS#${ws}`, SK: 'PLAN' }, UpdateExpression: 'SET trialStartedAt = if_not_exists(trialStartedAt, :at)', ExpressionAttributeValues: { ':at': at } });
      row = { ...(row || {}), trialStartedAt: row?.trialStartedAt || at };
    }
    const exempt = ['admin', 'superadmin'].includes(me.globalRole) || (superAdminEmail && workspace?.ownerEmail === superAdminEmail);
    return { plan: currentPlan(row).plan, trialStartedAt: row.trialStartedAt, exempt: Boolean(exempt) };
  }

  // Changes to a paid tool after the trial need a plan that covers it (reading stays open).
  async function requireFeature(me, ws, feature) {
    if (!FEATURE_PLAN[feature]) return;
    const { workspace } = await openWorkspace(me, ws);
    const access = featureAccess(await accessInfo(me, ws, workspace), feature);
    if (access.state === 'locked') {
      throw new HttpError(402, `${FEATURE_NAMES[feature]}'s free trial has ended. Choose the ${planById(access.needs).name} plan or higher under Plan & billing to keep making changes.`);
    }
  }

  route('GET', '/workspaces/{ws}/access', async (me, { ws }) => {
    const { workspace, role } = await openWorkspace(me, ws);
    const info = await accessInfo(me, ws, workspace);
    return { plan: info.plan, exempt: info.exempt, canManage: ['owner', 'admin'].includes(role), features: Object.fromEntries(Object.keys(FEATURE_PLAN).map((f) => [f, featureAccess(info, f)])) };
  });

  route('GET', '/workspaces/{ws}/billing', async (me, { ws }) => {
    const { role } = await openWorkspace(me, ws);
    const [row, orders, keys] = await Promise.all([
      get(`WS#${ws}`, 'PLAN'),
      queryAll({ KeyConditionExpression: 'PK = :pk AND begins_with(SK, :sk)', ExpressionAttributeValues: { ':pk': `WS#${ws}`, ':sk': 'BILLORD#' } }),
      getKeys(),
    ]);
    return {
      plan: currentPlan(row),
      plans: PLANS,
      canManage: ['owner', 'admin'].includes(role),
      lyrpayReady: lyrpay.usable(keys),
      orders: orders.map(orderOut).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 50),
    };
  });

  route('POST', '/workspaces/{ws}/billing/checkout', async (me, { ws }, body) => {
    const workspace = await manage(me, ws);
    const plan = paidPlan(body.plan);
    const period = PERIODS[body.period] ? body.period : null;
    if (!plan || !period) throw new HttpError(400, 'Choose a paid plan and monthly or yearly.');
    const keys = await getKeys();
    if (!lyrpay.usable(keys)) throw new HttpError(503, 'Pay with Lyrpay isn’t switched on yet. Please contact support@lyrsoft.com.');
    const id = newId();
    const amountCents = priceCents(plan.id, period);
    const at = now();
    const back = `${siteUrl}/app/#/w/${encodeURIComponent(ws)}/billing`;
    let payment;
    try {
      payment = await lyrpay.openPayment(keys, {
        orderId: `lyrsoft-plan-${id}`,
        amountCents,
        title: `Lyrsoft ${plan.name} (${PERIODS[period].label.toLowerCase()}) for ${workspace.name}`,
        returnUrl: `${back}?order=${id}`,
        cancelUrl: back,
        metadata: { workspace: ws, plan: plan.id, period },
        email: me.email,
      });
    } catch (error) {
      if (error instanceof lyrpay.LyrpayError) throw new HttpError(502, `Lyrpay: ${error.message}`);
      throw error;
    }
    await put({ PK: `WS#${ws}`, SK: `BILLORD#${id}`, id, wsId: ws, plan: plan.id, period, amountCents, status: 'pending', paymentId: payment.id, createdAt: at, createdBy: me.email, createdById: me.userId });
    await put({ PK: `BILLORD#${id}`, SK: 'META', wsId: ws });
    return [201, { url: payment.url, orderId: id }];
  });

  route('POST', '/workspaces/{ws}/billing/orders/{id}/check', async (me, { ws, id }) => {
    await openWorkspace(me, ws);
    const order = ID_RE.test(id) ? await get(`WS#${ws}`, `BILLORD#${id}`) : null;
    if (!order) throw new HttpError(404, 'Order not found.');
    try {
      const fresh = await checkOrder(order);
      return { order: orderOut(fresh), plan: currentPlan(await get(`WS#${ws}`, 'PLAN')) };
    } catch (error) {
      if (error instanceof lyrpay.LyrpayError) throw new HttpError(502, `Lyrpay: ${error.message}`);
      throw error;
    }
  });

  // Lyrpay's callback: the raw body is what's signed.
  async function publicCallback(rawBody, signatureHeader) {
    const message = lyrpay.verify(await getKeys(), rawBody, signatureHeader);
    if (!message) return { statusCode: 401, body: 'bad signature' };
    const payment = message.payment || {};
    const id = String(payment.reference || '').replace(/^lyrsoft-plan-/, '');
    const meta = ID_RE.test(id) ? await get(`BILLORD#${id}`, 'META') : null;
    const order = meta ? await get(`WS#${meta.wsId}`, `BILLORD#${id}`) : null;
    if (!order) return { statusCode: 200, body: 'unknown order' }; // not ours: don't make Lyrpay retry
    if (message.type === 'payment.paid' && payment.status === 'paid' && payment.id === order.paymentId) await applyPaid(order, payment);
    return { statusCode: 200, body: 'ok' };
  }

  return { publicCallback, requireFeature };
}
