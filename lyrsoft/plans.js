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
export function currentPlan(row, now = new Date()) {
  if (row?.plan && paidPlan(row.plan) && row.paidThrough && Date.parse(row.paidThrough) > now.getTime()) {
    return { plan: row.plan, period: row.period || 'month', paidThrough: row.paidThrough, active: true };
  }
  return { plan: 'free', period: null, paidThrough: row?.paidThrough || null, active: false, lapsed: Boolean(row?.plan && row.plan !== 'free') };
}
