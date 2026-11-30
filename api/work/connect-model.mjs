// Connections: Lyrsoft talking to the chat apps other companies use, both ways. Pure functions, used by
// connect.mjs and tested in connect.test.mjs.
//
// Out: an incoming-webhook URL from Slack, Microsoft Teams, Discord or Google Chat. Lyrsoft posts chat
// messages, notes and Drive links to that channel. Only those services' webhook hosts are accepted, so
// the API can't be pointed at anything else.
// In: each connection can also get its own secret URL (lyrsoft.com/public/hook/<token>). A Slack slash
// command or Workflow, a Teams or Google Chat bot, Zapier, or any script that POSTs to it drops a message
// into a Lyr Chat chat or a note in Lyr Notes.

export const SERVICES = {
  slack: { name: 'Slack', help: 'Slack → Apps → Incoming Webhooks → Add to Slack, pick a channel, copy the Webhook URL (https://hooks.slack.com/services/…).' },
  teams: { name: 'Microsoft Teams', help: 'Teams channel → ⋯ → Workflows → “Post to a channel when a webhook request is received”, copy the URL.' },
  discord: { name: 'Discord', help: 'Discord channel → Edit Channel → Integrations → Webhooks → New Webhook → Copy Webhook URL.' },
  gchat: { name: 'Google Chat', help: 'Google Chat space → Apps & integrations → Webhooks → Add webhook, copy the URL (https://chat.googleapis.com/v1/spaces/…).' },
  webhook: { name: 'Other app (incoming only)', help: 'Lyrsoft gives you a URL; any app or script that can POST JSON { "text": "…" } can send to it.' },
};

export const CONNECTIONS_MAX = 30;
export const INBOUND_PER_HOUR = 300;
export const TEXT_MAX = 3500;
export const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;

// The webhook URL for a service, or an error. Hosts are fixed per service (no redirects are followed).
export function cleanWebhookUrl(service, value) {
  if (service === 'webhook') return null;
  let url;
  try {
    url = new URL(String(value || '').trim());
  } catch {
    throw new Error(`Paste the ${SERVICES[service]?.name || ''} webhook URL.`);
  }
  const host = url.hostname.toLowerCase();
  const ok = url.protocol === 'https:' && !url.username && !url.password && !url.port && {
    slack: host === 'hooks.slack.com' && /^\/(services|workflows|triggers)\//.test(url.pathname),
    discord: ['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com'].includes(host) && /^\/api\/webhooks\/\d+\/[\w-]+/.test(url.pathname),
    teams: (/^[\w-]+\.webhook\.office\.com$/.test(host) || /^[\w-]+\.[\w-]+\.logic\.azure\.com$/.test(host) || /^[\w-]+\.environment\.api\.powerplatform\.com$/.test(host)),
    gchat: host === 'chat.googleapis.com' && /^\/v1\/spaces\/[\w-]+\/messages$/.test(url.pathname),
  }[service];
  if (!ok) throw new Error(`That isn’t a ${SERVICES[service]?.name || 'webhook'} webhook URL. ${SERVICES[service]?.help || ''}`);
  return url.toString();
}

// Only the end of a webhook URL is ever shown back (it's a secret).
export const maskUrl = (url) => (url ? `${new URL(url).hostname}/…${url.slice(-6)}` : '');

const clip = (text) => {
  const t = String(text || '').trim();
  return t.length > TEXT_MAX ? `${t.slice(0, TEXT_MAX - 1)}…` : t;
};

// The request body each service expects. `link` is { title, url } (a Drive file, a chat).
export function outboundPayload(service, { text, from = '', link = null }) {
  const lead = from ? `${from} (via Lyrsoft): ` : '';
  const body = clip(`${lead}${text || ''}`);
  if (service === 'slack') {
    const linkText = link ? `\n<${link.url}|${String(link.title).replace(/[<>|]/g, '')}>` : '';
    return { text: `${body}${linkText}`.trim(), unfurl_links: true };
  }
  if (service === 'discord') return { content: clip(`${body}${link ? `\n${link.title}: ${link.url}` : ''}`).slice(0, 2000), allowed_mentions: { parse: [] } };
  if (service === 'gchat') return { text: `${body}${link ? `\n<${link.url}|${link.title}>` : ''}`.trim() };
  if (service === 'teams') {
    const card = {
      type: 'AdaptiveCard', $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', version: '1.4',
      body: [{ type: 'TextBlock', text: body || ' ', wrap: true }],
      ...(link ? { actions: [{ type: 'Action.OpenUrl', title: String(link.title).slice(0, 80), url: link.url }] } : {}),
    };
    return { type: 'message', text: body, attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: card }] };
  }
  throw new Error('This connection only receives.');
}

// What came in on a connection's own URL, from whichever app sent it. Returns { text, from, reply? }
// or { challenge } for Slack's URL check.
export function parseInbound(body) {
  const b = body && typeof body === 'object' ? body : {};
  if (b.type === 'url_verification' && b.challenge) return { challenge: String(b.challenge).slice(0, 200) };
  // Slack Events API (a message in a channel the Lyrsoft app is in). Bots' own posts are ignored.
  if (b.event && typeof b.event === 'object') {
    if (b.event.bot_id || b.event.subtype) return { text: '' };
    return { text: clip(b.event.text), from: b.event.user ? `Slack user ${b.event.user}` : 'Slack', source: 'Slack' };
  }
  // Slack slash command or outgoing webhook (form posts).
  if (b.command || b.team_domain || (b.user_name && 'text' in b)) {
    return { text: clip(b.text), from: b.user_name || 'Slack', source: 'Slack', reply: Boolean(b.command) };
  }
  // Google Chat app events.
  if (b.message?.text !== undefined && b.space) return { text: clip(b.message.argumentText || b.message.text), from: b.user?.displayName || b.message.sender?.displayName || 'Google Chat', source: 'Google Chat' };
  // Microsoft Teams outgoing webhook.
  if (b.type === 'message' && b.from?.name !== undefined) return { text: clip(String(b.text || '').replace(/<at>[^<]*<\/at>/g, '').replace(/<[^>]+>/g, '')), from: b.from.name || 'Teams', source: 'Teams' };
  // Discord-style or plain JSON.
  const text = b.text ?? b.content ?? b.message ?? b.body ?? '';
  const from = b.from || b.username || b.user || b.author || '';
  return { text: clip(typeof text === 'string' ? text : JSON.stringify(text)), from: String(typeof from === 'string' ? from : from?.name || '').slice(0, 80), source: '' };
}

export function cleanTarget(value) {
  if (value?.type === 'notes') return { type: 'notes' };
  if (value?.type === 'chat' && /^(ws\.[\w-]{1,40}|dm\.[0-9a-f]{24}|grp\.[0-9a-f]{24})$/.test(String(value.conv))) return { type: 'chat', conv: String(value.conv) };
  return null;
}
