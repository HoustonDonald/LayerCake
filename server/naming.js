/**
 * Automatic session names (#221): when to ask for one, within what limits, and
 * whether the answer may still be used. The model is asked only through
 * summaries.js; what a name is and which one shows is names.js.
 * Design: docs/session-naming-design.md.
 *
 * What makes it run is a completed assistant turn reported by a session
 * LayerCake started (ingest.js, the Stop hook). Nothing else does: no timer
 * over idle sessions, no pass over history, nothing on opening a view. Off by
 * default. A Codex session also needs the second choice, since naming it sends
 * its conversation to Anthropic.
 *
 * The limits, each checked before anything is sent:
 *  - DAILY_LIMIT attempts a local day across the app, counted from the usage
 *    ledger. An attempt is written there BEFORE it is sent, so a restart or a
 *    second turn cannot get it back. Failed and interrupted ones count. A
 *    ledger that cannot be read stops naming rather than reading as empty.
 *  - one request at a time (this module's queue, and summaries.js's slot)
 *  - INTERVAL_MS between attempts for one chat. Nothing is scheduled for later:
 *    the next completed turn after it considers the newest work.
 *  - one attempt per newest task prompt: "resume" and "yes" are not tasks.
 *  - bounded input (NAMING_INPUT below), and the per-call limits in summaries.js
 *
 * An answer is used only if nothing changed under it: still enabled (and not
 * turned off in between), the name not chosen by the user since, and no newer
 * task prompt. One that returns while a reply is streaming waits for that turn
 * to end and is checked again.
 */

import crypto from 'node:crypto';

import { putLedgerEntry, readLedger, readPrefs } from './appdata.js';
import { codexConversation } from './codex.js';
import { onTurnEnd, turnOpenFor } from './ingest.js';
import { GENERATED_MAX, isProtected, isTaskTurn, readName, resolveName, transcriptSource, updateName, usefulTitle } from './names.js';
import { getReader } from './sessions.js';
import { NAMING_BUDGET_USD, NAMING_CALIBRATION, NAMING_MAX_OUTPUT_TOKENS, SUMMARY_MODEL, ledgerUsage, nameWithClaude, withModelSlot } from './summaries.js';
import { acquireToolUse } from './tool-use.js';

export const DAILY_LIMIT = 20;
const FEATURE = 'session-name';
/** Both are shortened by smoke only, which cannot wait ten minutes. */
const knob = (name, fallback) => {
  const v = Number(process.env[name]);
  return process.env[name] !== undefined && Number.isFinite(v) && v >= 0 ? v : fallback;
};
const INTERVAL_MS = knob('LAYERCAKE_NAMING_INTERVAL_MS', 10 * 60_000);
/** A turn's end is reported slightly before its last transcript record is certainly on disk. */
const SETTLE_MS = knob('LAYERCAKE_NAMING_SETTLE_MS', 1500);
const SETTLE_RETRIES = 2;

/** Characters sent, at most: the current name, the first task and the latest few exchanges. */
export const NAMING_INPUT = { goal: 600, prompt: 1200, reply: 800, exchanges: 3 };
const MAX_INPUT_CHARS = NAMING_INPUT.goal + (NAMING_INPUT.exchanges + 1) * (NAMING_INPUT.prompt + NAMING_INPUT.reply) + 500;

/** Characters kept from both ends: a long prompt's ask is often at the start, its point at the end. */
function ends(text, max) {
  const s = String(text || '').trim();
  if (s.length <= max) return s;
  const half = Math.floor((max - 5) / 2);
  return `${s.slice(0, half)} ... ${s.slice(-half)}`;
}

/**
 * The latest exchanges to send: the newest ones that state a task, plus the
 * last exchange when it only continued one, since its reply is the newest work.
 */
function latestExchanges(exchanges) {
  const tasks = exchanges.filter((e) => e.task).slice(-NAMING_INPUT.exchanges);
  const last = exchanges.at(-1);
  return last && !last.task ? [...tasks, last] : tasks;
}

export function namingInput(currentName, context) {
  const parts = [
    `Current name: ${currentName || '(none yet)'}`,
    `Original goal:\n${ends(context.goal, NAMING_INPUT.goal) || '(unknown)'}`,
    'Latest exchanges, oldest first:',
  ];
  for (const e of latestExchanges(context.exchanges)) {
    parts.push(`<user>\n${ends(e.prompt, NAMING_INPUT.prompt)}\n</user>\n<assistant>\n${ends(e.reply, NAMING_INPUT.reply)}\n</assistant>`);
  }
  return parts.join('\n\n').slice(0, MAX_INPUT_CHARS);
}

const GENERIC_RE = /^(?:new (?:claude |codex )?session|(?:(?:software )?development|coding|chat|work|claude(?: code)?|codex) session|untitled(?: session)?|session name|general (?:help|task|assistance)|no (?:task|name)(?: yet)?|none|unknown)$/i;
const PROSE_RE = /^(?:resume|resuming|continue|continuing|sure|okay|ok|here|here's|i |i'm|i'll|as an|certainly|sorry|unfortunately|name:|title:|the (?:current |new )?(?:name|title))|\b(?:ignore|disregard) (?:all |any )?(?:previous|prior|above)\b/i;

/**
 * The reply as { keep: true }, { title } or { rejected: why }. The reply is
 * model output over untrusted conversation text: one plain short title or KEEP
 * is all that is ever taken from it, and it is only ever shown, never run.
 */
export function readGeneratedName(reply) {
  let s = typeof reply === 'string' ? reply.trim() : '';
  if (!s) return { rejected: 'empty reply' };
  if (/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/.test(s)) return { rejected: 'more than one line, or control characters' };
  s = s.replace(/^["'“‘]+/, '').replace(/["'”’]+$/, '').replace(/\.+$/, '').trim();
  if (/^keep$/i.test(s)) return { keep: true };
  if (s.length < 3 || s.length > GENERATED_MAX) return { rejected: `not 3 to ${GENERATED_MAX} characters` };
  if (s.split(/\s+/).length > 8) return { rejected: 'more than 8 words' };
  if (/[<>{}[\]|`*\\]|https?:/i.test(s) || s.startsWith('#')) return { rejected: 'markup or a link' };
  if (PROSE_RE.test(s) || GENERIC_RE.test(s) || !usefulTitle(s)) return { rejected: 'not a task name' };
  return { title: s };
}

/** The conversation as naming needs it, or null: { source, goal, exchanges: [{ key, prompt, reply, task }], complete }. */
async function claudeContext(sessionId) {
  const reader = await getReader(sessionId);
  const prompts = reader.model.turns.filter((t) => t.kind === 'prompt');
  const exchanges = prompts.map((t) => ({ key: `${t.n}@${t.at}`, prompt: t.text, reply: t.responseText, task: isTaskTurn(t) }));
  const last = prompts.at(-1);
  return {
    source: transcriptSource(reader.model),
    goal: exchanges.find((e) => e.task)?.prompt || null,
    exchanges,
    complete: Boolean(last && last.responseText && !last.interrupted),
  };
}

async function codexContext(sessionId) {
  const found = await codexConversation(sessionId);
  const exchanges = found.turns.map((t) => ({ key: t.key, prompt: t.prompt, reply: t.reply, task: isTaskTurn({ kind: 'prompt', text: t.prompt }) }));
  const last = found.turns.at(-1);
  return {
    source: { providerName: found.name, prompt: found.preview },
    // Only the newest turns are read, so the first prompt comes from the thread's preview.
    goal: found.preview || exchanges.find((e) => e.task)?.prompt || null,
    exchanges,
    complete: Boolean(last && last.status === 'completed' && last.reply),
  };
}

const readContext = (tool, id) => (tool === 'codex' ? codexContext(id) : claudeContext(id));

const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();

export function attemptsToday(ledger, now = Date.now()) {
  return ledger.filter((e) => e?.feature === FEATURE && sameDay(e.reservedAt || e.at, now)).length;
}

/** A failure that every later attempt would repeat: signing in, a usage limit, no claude at all. */
const PAUSE_RE = /log ?in|logged out|authenticat|unauthori[sz]ed|invalid (?:api )?key|api key|credit balance|usage limit|rate limit|quota|billing|was not found on PATH/i;

/**
 * `onNamed(tool, sessionId)` is told when a chat's name changed.
 * `onCodexThread(sessionId, source)` is given what a Codex thread offers as a
 * name, which is read locally at a turn's end whether or not naming is on.
 */
export function createNaming({ onNamed = () => {}, onCodexThread = () => {} } = {}) {
  const queue = new Map(); // "tool:id" -> { tool, sessionId, retries }
  const timers = new Map();
  const held = new Map(); // answers waiting for a streaming turn to end
  let allowed = { claude: false, codex: false };
  // Goes up whenever naming is turned off, so an answer asked for before that
  // is dropped even if naming is back on when it arrives.
  let epoch = { claude: 0, codex: 0 };
  let pumping = null;
  let stopped = false;
  let paused = null;
  let lastProblem = null;
  let running = null;
  let abort = null;
  let unsubscribe = null;
  let syncing = Promise.resolve();

  const note = (message) => {
    lastProblem = { at: new Date().toISOString(), message: String(message).slice(0, 300) };
  };

  function sync() {
    syncing = syncing.then(async () => {
      const prefs = await readPrefs().catch(() => ({}));
      const next = { claude: prefs.autoName === true, codex: prefs.autoName === true && prefs.autoNameCodex === true };
      for (const tool of ['claude', 'codex']) {
        if (!allowed[tool] || next[tool]) continue;
        epoch = { ...epoch, [tool]: epoch[tool] + 1 };
        for (const map of [queue, held]) for (const key of [...map.keys()]) if (key.startsWith(`${tool}:`)) map.delete(key);
      }
      // Turning the feature off and on again is how a pause is lifted.
      if (!next.claude) {
        paused = null;
        lastProblem = null;
      }
      allowed = next;
    });
    return syncing;
  }

  async function enabled(tool) {
    await sync();
    return !stopped && allowed[tool];
  }

  function enqueue(tool, sessionId, retries = 0, delay = SETTLE_MS) {
    if (stopped) return;
    const key = `${tool}:${sessionId}`;
    clearTimeout(timers.get(key));
    const timer = setTimeout(() => {
      timers.delete(key);
      queue.set(key, { tool, sessionId, retries });
      pump();
    }, delay);
    timer.unref?.();
    timers.set(key, timer);
  }

  function pump() {
    if (pumping || stopped) return;
    pumping = (async () => {
      while (queue.size && !stopped) {
        const [key, job] = queue.entries().next().value;
        queue.delete(key);
        try {
          await consider(key, job);
        } catch (err) {
          note(err.message);
        }
      }
    })().finally(() => {
      pumping = null;
      if (queue.size) pump();
    });
  }

  /** Applies an answer if it is still current. Resolves with what became of it, for the ledger. */
  async function apply(key, answer) {
    const { tool, sessionId } = answer;
    if (!(await enabled(tool)) || epoch[tool] !== answer.epoch) return 'discarded: naming was turned off';
    const record = await readName(tool, sessionId);
    if (!record || record.rev !== answer.rev || record.mode === 'manual') return 'discarded: the name was chosen by hand';
    const context = await readContext(tool, sessionId);
    if (context.exchanges.findLast((e) => e.task)?.key !== answer.promptKey) return 'discarded: a newer task arrived';
    if (isProtected(record, context.source)) return 'discarded: the session has a title of its own';
    if (turnOpenFor(tool, sessionId)) {
      held.set(key, answer);
      return 'waiting for the reply in progress to finish';
    }
    let applied = false;
    await updateName(tool, sessionId, (r) => {
      // Checked again inside the record's own queue: a rename made during the reads above wins.
      if (r.rev !== answer.rev || r.mode === 'manual') return null;
      applied = true;
      return { ...r, auto: { title: answer.title, at: new Date().toISOString(), model: answer.model }, rev: r.rev + 1 };
    });
    if (!applied) return 'discarded: the name was chosen by hand';
    onNamed(tool, sessionId);
    return 'named';
  }

  async function consider(key, job) {
    const { tool, sessionId } = job;
    if (!(await enabled(tool))) return;
    const waiting = held.get(key);
    if (waiting) {
      held.delete(key);
      const outcome = await apply(key, waiting);
      await putLedgerEntry({ ...waiting.entry, outcome });
    }
    if (paused) return;
    const record = await readName(tool, sessionId);
    if (record?.mode === 'manual') return;
    let context;
    try {
      context = await readContext(tool, sessionId);
    } catch (err) {
      note(`Could not read this ${tool === 'codex' ? 'Codex' : 'Claude'} conversation, so it keeps its name: ${err.message}`);
      return;
    }
    if (isProtected(record, context.source)) return;
    const latest = context.exchanges.findLast((e) => e.task);
    if (!latest) return;
    if (!context.complete) {
      if (job.retries < SETTLE_RETRIES) enqueue(tool, sessionId, job.retries + 1, SETTLE_MS * 2);
      return;
    }
    if (record?.attempt?.promptKey === latest.key) return;
    if (record?.attempt && Date.now() - Date.parse(record.attempt.at) < INTERVAL_MS) return;
    await withModelSlot(() => dispatch(key, tool, sessionId, record, context, latest));
  }

  async function dispatch(key, tool, sessionId, seen, context, latest) {
    // The slot may have been busy with a summary: ask again whether to go ahead.
    if (!(await enabled(tool))) return;
    const record = await readName(tool, sessionId);
    if (record?.mode === 'manual' || (record?.rev || 0) !== (seen?.rev || 0)) return;
    const release = acquireToolUse('claude'); // throws while Claude Code updates: not an attempt
    try {
      const used = attemptsToday(await readLedger());
      if (used >= DAILY_LIMIT) {
        note(`Today's allowance of ${DAILY_LIMIT} naming attempts is used. Naming resumes tomorrow.`);
        return;
      }
      const current = resolveName(tool, record, context.source);
      const input = namingInput(current.source === 'neutral' || current.source === 'first-prompt' ? null : current.title, context);
      const reservedAt = new Date().toISOString();
      let entry = {
        id: crypto.randomUUID(), at: reservedAt, reservedAt, feature: FEATURE, tool, sessionId,
        model: SUMMARY_MODEL, status: 'running', ok: false, digestChars: input.length, error: null,
      };
      // Reserved before it is sent. If either write fails, nothing is sent.
      await putLedgerEntry(entry);
      let reserved;
      try {
        reserved = await updateName(tool, sessionId, (r) => ({ ...r, attempt: { at: reservedAt, promptKey: latest.key } }));
      } catch (err) {
        await putLedgerEntry({ ...entry, status: 'done', error: `Not sent: ${err.message}`.slice(0, 300) });
        throw err;
      }
      const started = Date.now();
      const asked = epoch[tool];
      abort = new AbortController();
      running = { tool, sessionId, at: reservedAt };
      let result = null;
      let failure = null;
      try {
        result = await nameWithClaude(input, { signal: abort.signal });
      } catch (err) {
        failure = err.message;
      } finally {
        running = null;
        abort = null;
      }
      const ok = Boolean(result && !result.is_error && typeof result.result === 'string');
      // A run stopped by its budget has an empty result and says why in `errors`.
      if (!ok) failure = failure || String(result?.result || (Array.isArray(result?.errors) && result.errors.join('; ')) || 'The naming run failed.');
      entry = {
        ...entry, ...ledgerUsage(result, SUMMARY_MODEL), status: 'done', at: new Date().toISOString(),
        durationMs: Date.now() - started, ok, error: ok ? null : failure.slice(0, 300),
      };
      await putLedgerEntry(entry);
      if (!ok) {
        note(failure);
        if (PAUSE_RE.test(failure)) paused = { at: entry.at, reason: failure.slice(0, 300) };
        return;
      }
      const reply = readGeneratedName(result.result);
      if (reply.keep) {
        await putLedgerEntry({ ...entry, outcome: 'kept the current name' });
        return;
      }
      if (reply.rejected) {
        note(`The reply was not a usable name (${reply.rejected}), so the name is unchanged.`);
        await putLedgerEntry({ ...entry, ok: false, error: `Unusable reply: ${reply.rejected}` });
        return;
      }
      const answer = { tool, sessionId, title: reply.title, model: entry.model, promptKey: latest.key, rev: reserved.rev, epoch: asked, entry };
      let outcome;
      try {
        outcome = await apply(key, answer);
      } catch (err) {
        note(`A new name could not be saved, so the name is unchanged: ${err.message}`);
        outcome = 'not saved';
      }
      await putLedgerEntry({ ...entry, outcome });
    } finally {
      release();
    }
  }

  /** A Codex thread's own name and first prompt, for its tab: a local read that spends nothing. */
  const threadReads = new Map();
  function readThread(sessionId) {
    const last = threadReads.get(sessionId);
    if (last?.pending || (last?.complete && Date.now() - last.at < 60_000)) return;
    threadReads.set(sessionId, { ...last, pending: true });
    codexConversation(sessionId)
      .then((found) => {
        const source = { providerName: found.name, prompt: found.preview };
        threadReads.set(sessionId, { at: Date.now(), complete: Boolean(found.name || found.preview), pending: false });
        onCodexThread(sessionId, source);
      })
      .catch(() => threadReads.set(sessionId, { at: Date.now(), complete: false, pending: false }));
    if (threadReads.size > 200) threadReads.delete(threadReads.keys().next().value);
  }

  return {
    sync,
    start() {
      if (unsubscribe || stopped) return;
      void sync();
      unsubscribe = onTurnEnd(({ tool, sessionId }) => {
        if (tool === 'codex') readThread(sessionId);
        enqueue(tool, sessionId);
      });
    },
    async stop() {
      stopped = true;
      unsubscribe?.();
      unsubscribe = null;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      queue.clear();
      held.clear();
      abort?.abort();
      // Long enough to write the ended run into the ledger; a longer wait would
      // hold up the close, and a "running" entry already reads as interrupted.
      let timer;
      await Promise.race([pumping, new Promise((resolve) => { timer = setTimeout(resolve, 3000); })]);
      clearTimeout(timer);
    },
    /** For the settings panel: what is on, what has been used, and why it is not naming. */
    async status() {
      await sync();
      let usedToday = null;
      let usageError = null;
      try {
        usedToday = attemptsToday(await readLedger());
      } catch (err) {
        usageError = err.message;
      }
      return {
        enabled: allowed.claude,
        codex: allowed.codex,
        limit: DAILY_LIMIT,
        usedToday,
        usageError,
        intervalMinutes: Math.round(INTERVAL_MS / 60_000),
        running: Boolean(running),
        paused,
        lastProblem,
        provider: {
          model: SUMMARY_MODEL,
          budgetUSD: Number(NAMING_BUDGET_USD),
          maxOutputTokens: NAMING_MAX_OUTPUT_TOKENS,
          maxInputChars: MAX_INPUT_CHARS,
        },
        calibration: NAMING_CALIBRATION,
        input: NAMING_INPUT,
      };
    },
  };
}
