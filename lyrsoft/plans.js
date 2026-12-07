// Lyrsoft subscription plans: one list shared by the website (home.html pricing), the app (Billing) and the
// work API (api/work/billing.mjs), so the price someone sees is the price they pay. Prices are US dollars per
// workspace; yearly is ten months' price for twelve.
export const PLANS = [
  {
    id: 'free',
    name: 'Free',
    monthly: 0,
    tagline: 'For trying Lyrsoft with a small team.',
    features: ['Lyrsoft Work boards and items', 'Lyr Chat messages, voice and video calls', 'Contacts and meetings', 'Community support'],
  },
  {
    id: 'starter',
    name: 'Starter',
    monthly: 19,
    tagline: 'For small businesses running day to day on Lyrsoft.',
    features: ['Everything in Free', 'Shared Mail inbox on your domain', 'Email marketing, signup and contact forms', 'HR, attendance and payroll', 'Email support'],
  },
  {
    id: 'business',
    name: 'Business',
    monthly: 49,
    popular: true,
    tagline: 'For growing teams that want every tool.',
    features: ['Everything in Starter', 'Costs & analytics, Ads & budget, Ad revenue', 'Uptime monitors, SEO audits and maintenance', 'Priority support', 'Help moving in from other tools'],
  },
  {
    id: 'enterprise',
    name: 'Enterprise',
    monthly: null,
    tagline: 'Custom software and SaaS built and run by Lyrsoft.',
    features: ['Everything in Business', 'Custom features and integrations', 'Dedicated engineer and SLA', 'Invoiced billing'],
  },
];

export const PERIODS = { month: { label: 'Monthly', months: 1 }, year: { label: 'Yearly', months: 12 } };

export const planById = (id) => PLANS.find((plan) => plan.id === id) || null;
export const paidPlan = (id) => {
  const plan = planById(id);
  return plan && plan.monthly > 0 ? plan : null;
};

// Whole US cents for a plan and period (yearly = 10 × monthly).
export function priceCents(planId, period) {
  const plan = paidPlan(planId);
  if (!plan || !PERIODS[period]) return null;
  return Math.round(plan.monthly * 100) * (period === 'year' ? 10 : 1);
}

export const formatUsd = (cents) => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;

// The new paid-through date: a renewal before the end adds on to it; after it lapsed, it starts today.
export function extendPaidThrough(current, period, now = new Date()) {
  const months = PERIODS[period]?.months;
  if (!months) throw new Error(`Unknown period ${period}`);
  const start = current && Date.parse(current) > now.getTime() ? new Date(current) : new Date(now);
  const day = start.getUTCDate();
  const next = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + months, 1, start.getUTCHours(), start.getUTCMinutes(), start.getUTCSeconds()));
  const lastDay = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
  next.setUTCDate(Math.min(day, lastDay));
  return next.toISOString();
}

// What a workspace is on right now: a paid plan until its paid-through date, else Free.
// A plan Lyr staff granted (granted: true, e.g. free Enterprise for some months) counts the same way, Enterprise included.
export function currentPlan(row, now = new Date()) {
  const known = paidPlan(row?.plan) || (row?.granted === true && planById(row?.plan) && row.plan !== 'free');
  if (row?.plan && known && row.paidThrough && Date.parse(row.paidThrough) > now.getTime()) {
    return { plan: row.plan, period: row.period || 'month', paidThrough: row.paidThrough, active: true, ...(row.granted ? { granted: true } : {}) };
  }
  return { plan: 'free', period: null, paidThrough: row?.paidThrough || null, active: false, lapsed: Boolean(row?.plan && row.plan !== 'free') };
}

// Which plan each workspace tool needs. Tools not listed (boards, chat, contacts, meetings) are free.
export const FEATURE_PLAN = { marketing: 'starter', hr: 'starter', growth: 'business', finance: 'business', ops: 'business', seo: 'business', ads: 'business' };
export const FEATURE_NAMES = { marketing: 'Marketing', hr: 'HR & payroll', growth: 'Ads & budget', finance: 'Costs & analytics', ops: 'Performance & maintenance', seo: 'SEO', ads: 'Ad revenue' };
export const TRIAL_DAYS = 14;
const RANK = { free: 0, starter: 1, business: 2, enterprise: 3 };

export const planCovers = (plan, feature) => !FEATURE_PLAN[feature] || (RANK[plan] ?? 0) >= RANK[FEATURE_PLAN[feature]];

// What a workspace may do with a tool: 'open' (plan covers it, or exempt), 'trial' (in the free trial) or
// 'locked' (trial over: the tool can be read but not changed until someone subscribes).
export function featureAccess({ plan, trialStartedAt, exempt }, feature, now = new Date()) {
  if (exempt || planCovers(plan, feature)) return { state: 'open' };
  const ends = new Date(Date.parse(trialStartedAt || now.toISOString()) + TRIAL_DAYS * 864e5);
  return ends > now ? { state: 'trial', trialEndsAt: ends.toISOString(), needs: FEATURE_PLAN[feature] } : { state: 'locked', trialEndsAt: ends.toISOString(), needs: FEATURE_PLAN[feature] };
}
