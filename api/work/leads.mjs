// Website enquiries from every Lyr product's contact form: validation, each product's leads board template
// and the message filed into a Lyrsoft Mail inbox. Pure functions (see leads.test.mjs).
// lyrsoft.com has its own form; Lyrcloud's contact page and the lead widget on Lyrpay, Lyrtrip and Lyrshop
// (lyrsoft/lyr-leads.js) post { product } to the same route, POST /public/contact.
import { EMAIL_RE, ValidationError } from './model.mjs';

export const CONTACT_LIMIT_PER_HOUR = 5;

const text = (value, max) => String(value ?? '').trim().slice(0, max);
const fail = (message) => {
  throw new ValidationError(message);
};

export const SERVICES = ['Web application', 'Mobile app', 'Cloud & DevOps', 'AI integration', 'UI/UX design', 'Support & maintenance'];
export const BUDGETS = ['Under $10k', '$10k – $50k', '$50k – $150k', '$150k+'];

// Each product's lead sheet. topics fill the form's dropdown and the board's Topic column; mailbox is where
// enquiries are filed when Lyrsoft Mail has that inbox, otherwise support@lyrsoft.com.
export const PRODUCTS = {
  lyrsoft: { name: 'Lyrsoft', site: 'lyrsoft.com', mailbox: 'support@lyrsoft.com', topicTitle: 'Service', topics: SERVICES, budgets: true },
  lyrcloud: { name: 'Lyrcloud', site: 'lyrcloud.com', mailbox: 'support@lyrcloud.com', topicTitle: 'Topic', topics: ['Domains & DNS', 'CDN & performance', 'Security & DDoS protection', 'Edge Functions & storage', 'Cloud clusters', 'Enterprise plan', 'Something else'] },
  lyrshop: { name: 'Lyrshop', site: 'lyrshop.com', mailbox: 'support@lyrshop.com', topicTitle: 'Topic', topics: ['Shopping & orders', 'Selling on Lyrshop', 'Brand partnership', 'Wholesale', 'Something else'] },
  lyrpay: { name: 'Lyrpay', site: 'lyrpay.com', mailbox: 'support@lyrpay.com', topicTitle: 'Topic', topics: ['Personal account', 'Business payments', 'Developer API', 'Cards & payouts', 'Partnership', 'Something else'] },
  lyrtrip: { name: 'Lyrtrip', site: 'lyrtrip.com', mailbox: 'support@lyrtrip.com', topicTitle: 'Topic', topics: ['Flights', 'Hotels', 'Help with a booking', 'Travel agency or group', 'Partnership', 'Something else'] },
};
export const productOf = (key) => (Object.hasOwn(PRODUCTS, key) ? key : 'lyrsoft');

// Returns the cleaned enquiry, or null for a bot (the hidden "website" field is filled in).
export function cleanContact(body) {
  if (text(body?.website, 200)) return null;
  const product = productOf(body?.product);
  const info = PRODUCTS[product];
  const contact = {
    product,
    name: text(body?.name, 100),
    email: text(body?.email, 254).toLowerCase(),
    company: text(body?.company, 120),
    service: info.topics.includes(body?.service) ? body.service : '',
    budget: info.budgets && BUDGETS.includes(body?.budget) ? body.budget : '',
    message: text(body?.message, 5000),
  };
  if (!contact.name) fail('Please tell us your name.');
  if (!EMAIL_RE.test(contact.email)) fail('Please enter a valid email address.');
  if (contact.message.length < 10) fail(product === 'lyrsoft' ? 'Please tell us a little more about your project.' : 'Please tell us a little more.');
  return contact;
}

const status = (id, title, labels) => ({ id, title, type: 'status', labels: labels.map(([labelId, label, color]) => ({ id: labelId, label, color })) });

export function leadsBoard(product = 'lyrsoft') {
  const info = PRODUCTS[productOf(product)];
  return {
    name: product === 'lyrsoft' ? 'Website leads' : `${info.name} leads`,
    description: `Every message from the ${info.site} contact form. Reply from the support inbox in Mail.`,
    columns: [
      status('stage', 'Stage', [
        ['new', 'New', '#579bfc'],
        ['contacted', 'Contacted', '#fdab3d'],
        ['proposal', 'Proposal sent', '#a25ddc'],
        ['won', 'Won', '#00c875'],
        ['lost', 'Lost', '#e2445c'],
      ]),
      { id: 'owner', title: 'Owner', type: 'person' },
      { id: 'email', title: 'Email', type: 'text' },
      { id: 'company', title: 'Company', type: 'text' },
      { id: 'service', title: info.topicTitle, type: 'text' },
      ...(info.budgets ? [{ id: 'budget', title: 'Budget', type: 'text' }] : []),
      { id: 'followup', title: 'Follow up', type: 'date' },
      { id: 'message', title: 'Message', type: 'text' },
    ],
    groups: [
      { id: 'inbound', title: 'Inbound', color: '#579bfc' },
      { id: 'qualified', title: 'Qualified', color: '#a25ddc' },
      { id: 'closed', title: 'Closed', color: '#00c875' },
    ],
  };
}

export function leadValues(contact) {
  const values = { stage: 'new', email: contact.email, company: contact.company, service: contact.service, budget: contact.budget, message: contact.message.slice(0, 2000) };
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value));
}

export function contactSubject(contact) {
  const product = productOf(contact.product);
  return `${product === 'lyrsoft' ? 'Website' : PRODUCTS[product].name} enquiry from ${contact.name}${contact.company ? ` (${contact.company})` : ''}`;
}

export function contactText(contact, leadUrl) {
  const details = [
    ['Name', contact.name],
    ['Email', contact.email],
    ['Company', contact.company],
    [PRODUCTS[productOf(contact.product)].topicTitle, contact.service],
    ['Budget', contact.budget],
  ].filter(([, value]) => value);
  return [
    contact.message,
    '',
    '—',
    ...details.map(([label, value]) => `${label}: ${value}`),
    '',
    `Sent from the ${PRODUCTS[productOf(contact.product)].site} contact form. Lead: ${leadUrl}`,
  ].join('\n');
}
