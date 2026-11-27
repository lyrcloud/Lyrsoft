// "Start" on lyrsoft.com: every service and SaaS card opens the app signed in and gets the visitor going.
//   POST /start/workspace   { name? }  -> { workspace }   the caller's first workspace they own (made if they have none)
//   POST /start/project     { brief, service?, budget? } -> { workspace, boardId, plan, ai }
//        AI (Gemini first, Claude when Gemini is busy, as Lyrbot) turns a few sentences into a project plan; it
//        becomes a Lyrsoft Work board (one group per phase, one item per task) in the caller's workspace, and the
//        brief is filed as a lead for the Lyrsoft team. Without AI keys or when AI fails, a plan template is used.
import Anthropic from '@anthropic-ai/sdk';
import { askGemini, LYRBOT_GEMINI_MODELS, LYRBOT_MODEL } from './lyrbot.mjs';

export const START_PROJECTS_PER_DAY = 10;
const PHASES_MAX = 6;
const TASKS_MAX = 8;
const COLORS = ['#579bfc', '#a25ddc', '#fdab3d', '#00c875', '#ff642e', '#037f4c'];

const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

export const PLAN_SYSTEM = `You are Lyrsoft's project planner. Lyrsoft is a software development studio (web apps, mobile apps, SaaS products, AI integration, UI/UX design, DevOps and support).
Turn the client's brief into a practical first project plan. Answer with ONLY a JSON object, no prose and no code fences:
{"title": "short project name, max 60 chars", "summary": "2-3 sentences: what will be built and for whom",
 "phases": [{"name": "phase name", "tasks": [{"name": "task, max 80 chars", "days": whole number of working days, "priority": "high"|"medium"|"low"}]}],
 "questions": ["up to 4 questions Lyrsoft should ask the client"]}
Use 3 to 5 phases (for example Discover, Design, Build, Launch) and 3 to 6 tasks per phase. Be specific to the brief. Don't invent prices.`;

// A plan from the AI's answer, cleaned and capped; null when it isn't usable JSON.
export function planFromText(raw) {
  const match = String(raw || '').match(/\{[\s\S]*\}/);
  if (!match) return null;
  let data;
  try {
    data = JSON.parse(match[0]);
  } catch {
    return null;
  }
  const phases = (Array.isArray(data.phases) ? data.phases : [])
    .slice(0, PHASES_MAX)
    .map((phase) => ({
      name: text(phase?.name, 40),
      tasks: (Array.isArray(phase?.tasks) ? phase.tasks : []).slice(0, TASKS_MAX).map((task) => ({
        name: text(task?.name, 80),
        days: Math.max(1, Math.min(60, Math.round(Number(task?.days) || 1))),
        priority: ['high', 'medium', 'low'].includes(task?.priority) ? task.priority : 'medium',
      })).filter((task) => task.name),
    }))
    .filter((phase) => phase.name && phase.tasks.length);
  if (!phases.length) return null;
  return {
    title: text(data.title, 60) || 'New project',
    summary: text(data.summary, 600),
    phases,
    questions: (Array.isArray(data.questions) ? data.questions : []).map((q) => text(q, 200)).filter(Boolean).slice(0, 4),
  };
}

// The plan when AI isn't available: the four steps Lyrsoft works in.
export function templatePlan(brief, service) {
  const what = service || 'Software project';
  return {
    title: text(`${what}: ${brief}`, 60),
    summary: text(brief, 600),
    phases: [
      { name: 'Discover', tasks: [{ name: 'Kick-off call: goals, users and constraints', days: 1, priority: 'high' }, { name: 'Agree scope, budget and timeline', days: 2, priority: 'high' }] },
      { name: 'Design', tasks: [{ name: 'User flows and wireframes', days: 4, priority: 'medium' }, { name: 'Clickable prototype', days: 4, priority: 'medium' }, { name: 'Architecture plan', days: 2, priority: 'medium' }] },
      { name: 'Build', tasks: [{ name: 'Sprint 1 and demo', days: 10, priority: 'high' }, { name: 'Sprint 2 and demo', days: 10, priority: 'high' }, { name: 'Testing and fixes', days: 5, priority: 'medium' }] },
      { name: 'Launch & run', tasks: [{ name: 'Release', days: 2, priority: 'high' }, { name: 'Monitoring and support plan', days: 2, priority: 'low' }] },
    ],
    questions: [],
  };
}

// Board columns as defaultBoard, with phases as groups and tasks as items (due dates laid end to end).
export function planBoard(plan, defaultBoard, start = new Date()) {
  const board = defaultBoard(plan.title);
  board.description = plan.summary + (plan.questions.length ? `\n\nQuestions to settle: ${plan.questions.join(' · ')}` : '');
  board.groups = plan.phases.map((phase, i) => ({ id: `p${i + 1}`, title: phase.name, color: COLORS[i % COLORS.length] }));
  const items = [];
  const day = new Date(start);
  let position = 0;
  plan.phases.forEach((phase, i) => {
    for (const task of phase.tasks) {
      // Working days only.
      for (let left = task.days; left > 0;) {
        day.setUTCDate(day.getUTCDate() + 1);
        if (day.getUTCDay() !== 0 && day.getUTCDay() !== 6) left -= 1;
      }
      items.push({ groupId: `p${i + 1}`, name: task.name, values: { status: 'todo', priority: task.priority, due: day.toISOString().slice(0, 10) }, position: position++ });
    }
  });
  return { board, items };
}

let claude;
// Asks the AI once; returns its text, or null when no AI answered.
export async function askAi({ geminiKey, anthropicKey }, system, userText) {
  const conversation = [{ role: 'user', content: userText }];
  const deadline = Date.now() + 22_000; // API Gateway gives up at 30 s
  if (geminiKey) {
    for (const model of LYRBOT_GEMINI_MODELS) {
      const left = deadline - Date.now() - (anthropicKey ? 9_000 : 0);
      if (left < 3_000) break;
      try {
        return await askGemini(geminiKey, model, system, conversation, Math.min(10_000, left));
      } catch (error) {
        console.warn('start AI:', error.message);
      }
    }
  }
  if (!anthropicKey) return null;
  try {
    claude ??= new Anthropic({ apiKey: anthropicKey, maxRetries: 0 });
    const message = await claude.messages.create({ model: LYRBOT_MODEL, max_tokens: 3000, system, messages: conversation }, { timeout: Math.max(5_000, deadline - Date.now()) });
    return message.content.filter((block) => block.type === 'text').map((block) => block.text).join('').trim() || null;
  } catch (error) {
    console.error('start AI (Claude):', error.message);
    return null;
  }
}

export function registerStartRoutes(route, { db, HttpError, now, newId, createWorkspace, defaultBoard, cleanValues, aiKeys, countUse, fileLead }) {
  const { get, put, queryAll } = db;

  async function ownWorkspace(me, name) {
    const memberships = await queryAll({ IndexName: 'GSI1', KeyConditionExpression: 'GSI1PK = :pk', ExpressionAttributeValues: { ':pk': `USER#${me.email}` } });
    const owned = memberships.find((m) => m.role === 'owner') || memberships.find((m) => m.role === 'admin');
    if (owned) return { id: owned.wsId, name: owned.wsName, created: false };
    const label = text(name, 80) || `${text(me.name, 60) || me.email.split('@')[0]}'s workspace`;
    const { workspace } = await createWorkspace({ name: label, ownerEmail: me.email, ownerUserId: me.userId, ownerName: me.name, firstBoard: defaultBoard('Getting started') });
    return { id: workspace.wsId, name: workspace.name, created: true };
  }

  route('POST', '/start/workspace', async (me, _p, body) => ({ workspace: await ownWorkspace(me, body.name) }));

  route('POST', '/start/project', async (me, _p, body) => {
    const brief = String(body.brief ?? '').replace(/\r\n?/g, '\n').trim().slice(0, 3000);
    if (brief.length < 15) throw new HttpError(400, 'Tell us a little more about what you want to build (a sentence or two).');
    const service = text(body.service, 60);
    const budget = text(body.budget, 40);
    if ((await countUse(`start#${me.email}`, 'day')) > START_PROJECTS_PER_DAY) throw new HttpError(429, 'That’s enough new projects for today. Try again tomorrow, or message us.');
    const answer = await askAi(await aiKeys(), PLAN_SYSTEM, `Service: ${service || 'not sure'}\nBudget: ${budget || 'not sure'}\n\nBrief:\n${brief}`);
    const aiPlan = planFromText(answer);
    const plan = aiPlan || templatePlan(brief, service);
    const workspace = await ownWorkspace(me);
    const { board, items } = planBoard(plan, defaultBoard, new Date());
    const boardId = newId();
    const at = now();
    await put({ PK: `WS#${workspace.id}`, SK: `BOARD#${boardId}`, boardId, wsId: workspace.id, ...board, createdAt: at, updatedAt: at, createdBy: me.email });
    for (const item of items) {
      const itemId = newId();
      await put({ PK: `BOARD#${boardId}`, SK: `ITEM#${itemId}`, itemId, boardId, groupId: item.groupId, name: item.name, values: cleanValues(item.values, board.columns), position: item.position, createdAt: at, updatedAt: at, updatedBy: me.email });
    }
    await fileLead({ name: me.name || me.email, email: me.email, service, budget, message: `${brief}\n\nAI plan: ${plan.title} (${plan.phases.map((p) => p.name).join(' → ')}). Board in the client's workspace ${workspace.name}.` })
      .catch((error) => console.error('start lead', error));
    return [201, { workspace, boardId, plan, ai: Boolean(aiPlan) }];
  });

  return { ownWorkspace };
}
