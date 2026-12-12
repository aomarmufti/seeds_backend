// api/assistant.js — "Ask Seeds", the portal assistant for tutors and admins.
//
//   POST /api/assistant                          { messages } → { reply, proposals }
//   POST /api/assistant?action=confirm-lesson    { proposal fields } → bookings
//
// The first route answers a question; the model may *propose* a lesson but
// cannot create one. The second route is the person pressing Confirm on that
// proposal: it never involves the model, and it creates the lessons through
// lib/lessons.js — the same checks as the portal's Add-lesson modal — with
// the caller's own identity. A forged or edited proposal therefore gets
// exactly the access the person already had in the portal, and no more.
const Anthropic = require('@anthropic-ai/sdk');
const { applyCors } = require('../lib/cors');
const { dbGet } = require('../lib/db');
const { requireAuth } = require('../lib/auth');
const { checkRateLimit } = require('../lib/rateLimit');
const { logAdminAction } = require('../lib/auditLog');
const { createLessons } = require('../lib/lessons');
const { getClient, isConfigured } = require('../lib/assistant/client');
const { answer } = require('../lib/assistant/agent');

const ROLES = ['tutor', 'admin'];
// Cost ceiling per person. At the default model a question costs roughly
// 2–6p, so this caps one heavy user at about £2.40 a day.
const DAILY_QUESTIONS = Number(process.env.ASSISTANT_DAILY_LIMIT || 40);
const MAX_TURNS = 20;
const MAX_USER_CHARS = 2000;
const MAX_ASSISTANT_CHARS = 8000;

function validHistory(messages) {
  if (!Array.isArray(messages) || !messages.length) return null;
  const recent = messages.slice(-MAX_TURNS);
  // History must start with the user and alternate; anything else is
  // dropped from the front rather than rejected, so a long chat keeps working.
  while (recent.length && recent[0].role !== 'user') recent.shift();
  const out = [];
  for (const m of recent) {
    if (!m || !['user', 'assistant'].includes(m.role) || typeof m.content !== 'string') return null;
    const content = m.content.trim();
    if (!content) return null;
    const limit = m.role === 'user' ? MAX_USER_CHARS : MAX_ASSISTANT_CHARS;
    if (content.length > limit) {
      if (m.role === 'user') return null;
    }
    if (out.length && out[out.length - 1].role === m.role) return null;
    out.push({ role: m.role, content: content.slice(0, limit) });
  }
  if (!out.length || out[out.length - 1].role !== 'user') return null;
  return out;
}

async function confirmLesson(caller, b, res) {
  const lessonType = b.lessonType === 'alevel' ? 'alevel' : 'gcse';
  const { status, body } = await createLessons(caller, {
    enrolmentId: b.enrolmentId,
    startTime: b.startTime,
    recurringWeeks: Number(b.occurrences) || 1,
    intervalWeeks: Number(b.intervalWeeks) || 1,
    durationMins: Number(b.durationMins) || undefined,
    lessonType,
  });
  if (status === 201) {
    await logAdminAction({
      actor: caller.email, action: 'assistant-create-lesson',
      targetType: 'enrolment', targetId: b.enrolmentId || null,
      details: { via: 'assistant', created: body.created, skipped: body.skipped, startTime: b.startTime, intervalWeeks: b.intervalWeeks, occurrences: b.occurrences },
    });
  }
  return res.status(status).json(body);
}

module.exports = async (req, res) => {
  if (applyCors(req, res)) return;
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const caller = await requireAuth(req, res);
  if (!caller) return;
  if (!ROLES.includes(caller.role)) {
    return res.status(403).json({ error: 'The assistant is available to tutors and admins.' });
  }

  if (req.query && req.query.action === 'confirm-lesson') {
    return confirmLesson(caller, req.body || {}, res);
  }
  if (req.query && req.query.action) return res.status(400).json({ error: 'Unknown action' });

  if (!isConfigured()) {
    return res.status(503).json({ error: 'The assistant isn\'t switched on yet. An admin needs to add the Anthropic API key to the backend.' });
  }
  const history = validHistory(req.body && req.body.messages);
  if (!history) {
    return res.status(400).json({ error: `Send messages as alternating user/assistant text, ending with a question of at most ${MAX_USER_CHARS} characters.` });
  }
  const allowed = await checkRateLimit(`assistant:user:${caller.id}`, DAILY_QUESTIONS, 86400);
  if (!allowed) {
    return res.status(429).json({ error: `You've reached today's limit of ${DAILY_QUESTIONS} questions. It resets within 24 hours.` });
  }

  try {
    const profiles = await dbGet(`/profiles?id=eq.${caller.id}&select=full_name,tutor_name&limit=1`);
    const displayName = profiles[0]?.tutor_name || profiles[0]?.full_name || null;
    const started = Date.now();
    const result = await answer({ client: getClient(), caller, displayName, history });
    // One structured line per question: enough to see cost and latency in
    // Vercel's logs until the usage table lands (Shortcut: usage log story).
    console.log(JSON.stringify({
      level: 'info', context: 'assistant.usage', role: caller.role, user: caller.id,
      ms: Date.now() - started, proposals: result.proposals.length, ...result.usage,
    }));
    return res.status(200).json({ reply: result.reply, proposals: result.proposals });
  } catch (e) {
    console.error(JSON.stringify({ level: 'error', context: 'assistant', message: e.message, status: e.status || null }));
    if (e instanceof Anthropic.RateLimitError || e instanceof Anthropic.InternalServerError || e instanceof Anthropic.APIConnectionError) {
      return res.status(503).json({ error: 'The assistant is busy right now. Please try again in a minute.' });
    }
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
      return res.status(503).json({ error: 'The assistant isn\'t configured correctly. An admin needs to check the Anthropic API key.' });
    }
    // Never forward a raw provider or database message to the browser.
    return res.status(500).json({ error: 'Something went wrong answering that. Please try again.' });
  }
};
