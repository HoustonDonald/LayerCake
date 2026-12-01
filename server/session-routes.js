/**
 * /api/session* routes: session history, one session's detail and turns, a
 * live update stream, AI summaries, and LayerCake's own usage.
 *
 * Every route is behind the same guards as the rest of /api (they are
 * registered after them in app.js). Sessions are addressed only by an id that
 * sessions.js discovered, the way files are addressed only through a scan
 * result; nothing here accepts a path.
 *
 * These routes carry content (prompts and replies), unlike /api/watch, which
 * by rule carries paths and verbs only. That is why they are separate routes
 * and the watch stream stays as it is.
 */

import path from 'node:path';

import { dataRoot, readAiSummary, readCards, readLedger, writeCard } from './appdata.js';
import { computeHealth, HEALTH_STATES } from './health.js';
import { wrappedFor } from './ingest.js';
import { readHistory } from './history.js';
import { applyName, firstTask, readName, resolveName, transcriptSource } from './names.js';
import { projectSlug, rootState, samePathKey } from './paths.js';
import {
  discoverSessions,
  getReader,
  liveSessions,
  retentionDays,
  SESSION_ID_RE,
  subagentActivity,
} from './sessions.js';
import { RUN_TIMEOUT_MS, estimateSummary, sessionCard, summarizeWithClaude } from './summaries.js';
import { setTerminalName, terminalNameInputs } from './terminal.js';
import { MAX_TEXT_CHARS } from './transcript.js';

const PREVIEW_CHARS = 300;
const STREAM_POLL_MS = 1000;
const STREAM_KEEPALIVE_MS = 30000;
const MAX_STREAMS = 4;
/** A live session's card changes on every turn; rewriting it that often buys nothing. */
const PERSIST_MIN_MS = 60_000;

const lastPersisted = new Map();
const streams = new Set();
let summarizing = null;

function clip(text, max) {
  if (typeof text !== 'string') return '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function sendError(res, err) {
  res.status(err.status || 500).json({ message: err.message, code: err.code || null });
}

/** True when `child` is `dir` or inside it, compared the way the filesystem compares. */
function underDir(child, dir) {
  if (!child || !dir) return false;
  const c = samePathKey(child);
  const d = samePathKey(dir);
  return c === d || c.startsWith(d.endsWith(path.sep) ? d : d + path.sep);
}

function turnSummary(t) {
  return {
    n: t.n,
    at: t.at,
    endAt: t.endAt,
    kind: t.kind,
    preview: clip(t.text.replace(/\s+/g, ' ').trim(), PREVIEW_CHARS),
    images: t.images,
    source: t.source,
    queued: t.queued,
    interrupted: t.interrupted,
    responsePreview: clip(t.responseText.replace(/\s+/g, ' ').trim(), PREVIEW_CHARS),
    tools: t.tools.length,
    toolErrors: t.tools.filter((x) => x.error).length,
    running: t.tools.some((x) => !x.done),
    apiCalls: t.apiCalls,
    usage: t.usage,
    contextTokens: t.contextTokens,
    durationMs: t.durationMs,
  };
}

function sessionDetail(model) {
  return {
    sessionId: model.sessionId,
    cwd: model.cwd,
    gitBranch: model.gitBranch,
    version: model.version,
    entrypoint: model.entrypoint,
    firstAt: model.firstAt,
    lastAt: model.lastAt,
    aiTitle: model.aiTitle,
    customTitle: model.customTitle,
    agentName: model.agentName,
    awaySummaries: model.awaySummaries,
    modelId: model.modelId,
    modelName: model.modelName,
    models: model.models,
    effort: model.effort,
    permissionMode: model.permissionMode,
    planMode: model.planMode,
    totals: model.totals,
    context: model.context,
    compactions: model.compactions,
    errors: model.errors,
    notices: model.notices,
    subagents: model.subagents,
    instructions: model.instructions,
    skills: model.skills,
    mcp: model.mcp,
    hooks: model.hooks,
    filesEdited: model.filesEdited.slice(0, 500),
    filesEditedCount: model.filesEdited.length,
    toolFailures: model.toolFailures,
    permissionDenials: model.permissionDenials,
    // From each subagent's own status, not the last turn_duration record, which
    // is only written when a turn ends and so lags behind a completion.
    runningSubagents: model.subagents.filter((s) => s.status === 'running' || s.status === 'starting').length,
    costState: model.costState,
    continuedIn: model.continuedIn,
    parse: { lines: model.lines, badLines: model.badLines, unknown: model.unknown },
    turns: model.turns.map(turnSummary),
  };
}

/**
 * Whether a session is running. Claude Code's own pid file is the first
 * source, but it is written lazily: a session LayerCake launched had none
 * 30 s after start (measured 2026-09-26, before any prompt). For those the
 * launch's own reports answer instead: running while it has reported within
 * the report window (its status line re-runs on a timer), busy while a tool
 * is in flight. Silence past the window, whether from a crash, a closed tab or
 * a LayerCake restart, reads as not running, never as running forever (#4, #31).
 */
export function liveFrom(pidLive, wrapped, sessionId) {
  if (pidLive) return pidLive;
  if (!wrapped || !wrapped.reporting) return null;
  return { pid: null, sessionId, status: wrapped.running.length ? 'busy' : null, source: 'hooks' };
}

async function liveFor(sessionId, wrapped) {
  return liveFrom((await liveSessions()).find((s) => s.sessionId === sessionId), wrapped, sessionId);
}

/**
 * Why "Resume in Claude" may not continue this session from the scanned project
 * (#204), or null when it may. `claude --resume <id>` looks the session up in
 * the project folder named for its working directory (projectSlug), so the
 * transcript must be in the folder named for the scanned directory, which is
 * the one the launch starts in. That is decided from where discovery FOUND the
 * file, never from the cwd a transcript record claims; the cwd is only quoted
 * in the message. A running session is refused: two Claude Code processes
 * would append to one transcript.
 */
function resumeRefusal(reader, projectDir, live) {
  if (!projectDir) return { code: 'ESCANGONE', message: 'Scan the project first.' };
  const folder = path.basename(path.dirname(reader.file));
  const slug = projectSlug(projectDir);
  // The slug is ASCII letters, digits and dashes; NTFS folds case.
  const same = process.platform === 'win32' ? folder.toLowerCase() === slug.toLowerCase() : folder === slug;
  if (!same) {
    return {
      code: 'ENOTHERE',
      message: `Claude Code resumes a session only from the folder it started in, and this one started in ${reader.model.cwd || 'another folder'}. Scan that folder to resume it from LayerCake.`,
    };
  }
  if (live) return { code: 'ERUNNING', message: live.kind === 'bg'
    ? 'This session is running in the background. Attach to its existing process instead of starting a second copy.'
    : 'This session is running. Switch to its terminal instead: a second Claude Code on the same session would write into the same transcript.' };
  return null;
}

function attachRefusal(reader, projectDir, live) {
  const location = resumeRefusal(reader, projectDir, null);
  if (location) return location;
  if (live?.kind !== 'bg' || !Number.isInteger(live.pid) || live.pid <= 0) {
    return { code: 'ENOTBACKGROUND', message: 'This session has no running background process to attach to. Refresh its details; a stopped session can be resumed.' };
  }
  return null;
}

/** Recheck native background-session identity before attaching, never bypass resume guards (#226). */
export async function attachableSession(sessionId, projectDir) {
  const reader = await getReader(sessionId);
  const refusal = attachRefusal(reader, projectDir, await liveFor(reader.sessionId, wrappedView(reader)));
  if (refusal) throw Object.assign(new Error(`Not attached: ${refusal.message}`), { status: 409, code: refusal.code });
  return reader.sessionId;
}

/** The session id to resume in projectDir, or an HTTP-shaped error (#204). */
export async function resumableSession(sessionId, projectDir, { ownTerminal = false } = {}) {
  const reader = await getReader(sessionId);
  // `ownTerminal` is the question asked BEFORE a hand-off ends an embedded
  // terminal (#205): could this session be resumed here once its process is
  // gone? It is running, in the terminal about to be ended, so that one answer
  // is left out. The call after the end asks the whole question again.
  const live = ownTerminal ? null : await liveFor(reader.sessionId, wrappedView(reader));
  const refusal = resumeRefusal(reader, projectDir, live);
  if (refusal) {
    const err = new Error(`Not resumed: ${refusal.message}`);
    err.status = 409;
    err.code = refusal.code;
    throw err;
  }
  return reader.sessionId;
}

/** How long a Codex terminal with a call open must print nothing before it reads as an approval prompt. */
const CODEX_QUIET_MS = 5000;
/** How long after a Codex turn ends it reads as waiting for a prompt, as Claude Code's own idle notice does (60 s). */
const CODEX_IDLE_PROMPT_MS = 60_000;

export const TERMINAL_STATES = [
  { state: 'waiting', label: 'Waiting for you', rule: 'Claude Code: it reported a permission request or that it is waiting for input, with nothing since. Codex reports no prompt, so this is an inference there: a tool call that started and has not finished while its terminal has printed nothing for 5 s (most likely an approval prompt), or 60 s since its turn ended.' },
  { state: 'working', label: 'Working', rule: 'A turn is open by its reports (a prompt or a tool call, and no end of turn since), or Claude Code reports it busy, or its transcript was written in the last 15 seconds.' },
  { state: 'idle', label: 'Idle', rule: 'Running, with no turn open.' },
  { state: 'unknown', label: 'Not reporting', rule: 'A Codex terminal started without "Share Codex activity", or one that has not reported yet: only the terminal itself shows what it is doing.' },
];

/**
 * Each running embedded terminal's state for its tab (#207), by terminal id.
 * The terminal's process is LayerCake's own child, so "running" is known and
 * only what it is doing is asked. Claude Code terminals reuse the session
 * view's evidence (computeHealth); Codex has hooks alone, and less of them.
 */
export async function terminalStates(terminals, { now = Date.now(), codexActivity = () => null } = {}) {
  const out = {};
  const running = terminals.filter((t) => t.running);
  if (!running.length) return out;
  const pidLive = running.some((t) => t.tool === 'claude') ? await liveSessions().catch(() => []) : [];
  for (const t of running) {
    try {
      if (t.tool === 'codex') {
        const a = t.sessionId && t.launchId ? codexActivity(t.launchId, t.sessionId) : null;
        if (!a || a.turnOpen === null) {
          out[t.id] = { state: 'unknown', detail: t.reportsActivity ? 'No report from Codex yet' : 'Activity not shared with LayerCake', since: null, inferred: false };
          continue;
        }
        const quietMs = t.lastOutputAt ? now - Date.parse(t.lastOutputAt) : 0;
        if (a.pendingSince && quietMs >= CODEX_QUIET_MS) {
          out[t.id] = { state: 'waiting', detail: 'Most likely waiting for your approval: a tool call has not finished and the terminal is quiet', since: t.lastOutputAt, inferred: true };
        } else if (a.turnOpen) {
          out[t.id] = { state: 'working', detail: a.pendingSince ? 'A tool call is running' : 'A turn is open', since: a.turnAt, inferred: false };
        } else if (now - Date.parse(a.turnAt) >= CODEX_IDLE_PROMPT_MS) {
          out[t.id] = { state: 'waiting', detail: 'Its turn ended; waiting for your next prompt', since: a.turnAt, inferred: true };
        } else {
          out[t.id] = { state: 'idle', detail: 'Its turn ended', since: a.turnAt, inferred: false };
        }
        continue;
      }
      const reader = t.sessionId ? await getReader(t.sessionId).catch(() => null) : null;
      const wrapped = t.sessionId ? (reader ? wrappedView(reader) : wrappedFor(t.sessionId)) : null;
      if (wrapped?.waiting) {
        out[t.id] = { state: 'waiting', detail: wrapped.waiting.message || 'Waiting for you', since: wrapped.waiting.at, inferred: false };
        continue;
      }
      const tool = wrapped?.running.at(-1);
      let working = Boolean(tool) || wrapped?.turnOpen === true;
      let detail = tool ? (tool.summary || tool.name || 'A tool is running') : working ? 'A turn is open' : null;
      let since = tool?.at || (wrapped?.turnAt ?? null);
      let flags = [];
      if (reader) {
        const live = liveFrom(pidLive.find((s) => s.sessionId === t.sessionId), wrapped, t.sessionId) || { pid: null, sessionId: t.sessionId, status: null, source: 'terminal' };
        const health = computeHealth(reader.model, live, { mtimeMs: reader.mtimeMs, wrapped, now });
        flags = health.flags.filter((f) => f !== 'waiting');
        if (!working && health.base === 'working') {
          working = true;
          detail = health.reasons.at(-1);
          since = null;
        }
      }
      out[t.id] = { state: working ? 'working' : 'idle', detail: detail || (reader ? 'Running, not busy' : 'Nothing said yet'), since, inferred: false, flags };
    } catch {
      out[t.id] = { state: 'unknown', detail: 'Its state could not be read', since: null, inferred: false };
    }
  }
  return out;
}

/** A launched session's reported state, with the transcript as evidence for tools that ended unreported (#23). */
function wrappedView(reader) {
  return wrappedFor(reader.sessionId, { toolDone: (id) => reader.toolDone(id) });
}

/**
 * Brings each listed terminal's name up to date with the chat in it (names.js):
 * a pinned or automatic name, a title the provider changed, or the first task
 * once there is one. A chat whose source is gone keeps the name it had.
 */
export async function nameTerminals(terminals) {
  for (const t of terminals) {
    const { pending, providerSource } = terminalNameInputs(t.id);
    if (!t.sessionId) {
      setTerminalName(t.id, null, pending ? { title: pending, source: 'you', mode: 'manual', at: null } : resolveName(t.tool, null));
      continue;
    }
    const record = await readName(t.tool, t.sessionId);
    let from = providerSource || {};
    if (t.tool === 'claude') {
      const reader = await getReader(t.sessionId).catch(() => null);
      from = reader ? transcriptSource(reader.model) : {};
    }
    const name = resolveName(t.tool, record, from);
    if (name.source === 'neutral' && t.name && t.name.source !== 'neutral' && t.name.mode === name.mode) continue;
    setTerminalName(t.id, t.sessionId, name);
  }
}

/**
 * Persists a card when it changed, at most once a minute per session. A failure
 * here must not fail the listing, so it is reported rather than thrown.
 */
async function persistCard(card, stored, now) {
  if (stored && stored.size === card.size && stored.mtimeMs === card.mtimeMs) return false;
  if (stored && now - (lastPersisted.get(card.sessionId) || 0) < PERSIST_MIN_MS) return false;
  await writeCard(card);
  lastPersisted.set(card.sessionId, now);
  return true;
}

export function registerSessionRoutes(app, { projectFor = () => null } = {}) {
  /**
   * Every session LayerCake can show, in three kinds:
   *   sessions    transcript on disk (full detail available)
   *   expired     transcript cleaned up, but LayerCake kept its card
   *   promptOnly  known only from history.jsonl: prompts, no replies
   * `dir` limits the list to sessions whose working directory is that
   * directory or inside it; without it, every project is included.
   */
  app.get('/api/sessions', async (req, res) => {
    try {
      const dir = String(req.query.dir || '').trim();
      const [found, live, retention, history, stored] = await Promise.all([
        discoverSessions({ force: true }),
        liveSessions(),
        retentionDays(),
        readHistory(),
        readCards().catch(() => new Map()),
      ]);
      const liveById = new Map(live.map((s) => [s.sessionId, s]));
      const now = Date.now();
      const inScope = (cwd) => !dir || underDir(cwd, dir);

      const sessions = [];
      let saved = 0;
      let persistError = null;
      for (const info of found.values()) {
        let reader;
        try {
          reader = await getReader(info.sessionId);
        } catch {
          continue;
        }
        const card = sessionCard(reader.model, { size: reader.size, mtimeMs: reader.mtimeMs }, retention);
        try {
          if (await persistCard(card, stored.get(card.sessionId), now)) saved += 1;
        } catch (err) {
          persistError = err.message;
        }
        if (!inScope(card.cwd)) continue;
        const w = wrappedView(reader);
        const l = liveFrom(liveById.get(card.sessionId), w, card.sessionId);
        sessions.push({
          ...card,
          transcript: 'on-disk',
          live: Boolean(l),
          status: l?.status || null,
          pid: l?.pid || null,
          launched: Boolean(w),
          // Launched, not ended, not running by its reports: never reported
          // (blocked channels), not since a restart, or stopped reporting.
          quiet: !l && w?.quiet ? (w.neverReported ? 'blocked' : w.restored && !w.lastSeenAt ? 'restart' : 'silent') : null,
        });
      }

      const expired = [];
      for (const card of stored.values()) {
        if (found.has(card.sessionId) || !inScope(card.cwd)) continue;
        // An AI summary was paid for once; it must outlive the transcript it
        // summarized, which is the whole point of keeping the card.
        const aiSummary = await readAiSummary(card.sessionId).catch(() => null);
        expired.push({ ...card, transcript: 'expired', live: false, aiSummary });
      }

      const byId = new Map();
      for (const h of history) {
        if (!h.sessionId || !SESSION_ID_RE.test(h.sessionId)) continue;
        if (found.has(h.sessionId) || stored.has(h.sessionId)) continue;
        if (!inScope(h.project)) continue;
        const g = byId.get(h.sessionId) || { sessionId: h.sessionId, cwd: h.project, prompts: 0, startedAt: h.at, lastAt: h.at, firstPrompt: h.text };
        g.prompts += 1;
        g.lastAt = h.at || g.lastAt;
        byId.set(h.sessionId, g);
      }
      // Its first prompt that states a task, as history.jsonl has them.
      const taskOf = (id) => firstTask(history.filter((h) => h.sessionId === id).map((h) => ({ kind: 'prompt', text: h.text })));
      const promptOnly = [...byId.values()].map((g) => {
        const name = resolveName('claude', null, { prompt: taskOf(g.sessionId) });
        return {
          ...g,
          title: name.title,
          titleSource: name.source,
          customTitle: null,
          aiTitle: null,
          firstTask: name.source === 'first-prompt' ? name.title : null,
          firstPrompt: clip(g.firstPrompt, 400),
          transcript: 'none',
          live: false,
        };
      });

      const byRecent = (a, b) => String(b.lastAt || '').localeCompare(String(a.lastAt || ''));
      // After the cards are persisted: a kept card holds what the transcript
      // said, and LayerCake's own names live in their own records.
      await Promise.all([...sessions, ...expired, ...promptOnly].map(async (card) => {
        applyName(card, await readName('claude', card.sessionId));
      }));
      // A refused data folder is reported here, not a 500 for the whole list (#88).
      const data = rootState(dataRoot);
      res.json({
        dir: dir || null,
        retentionDays: retention,
        dataRoot: data.root,
        dataRootError: data.error,
        live,
        sessions: sessions.sort(byRecent),
        expired: expired.sort(byRecent),
        promptOnly: promptOnly.sort(byRecent),
        persist: { saved, error: persistError || data.error },
        states: HEALTH_STATES,
      });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/session/:id', async (req, res) => {
    try {
      const reader = await getReader(req.params.id);
      const wrapped = wrappedView(reader);
      const live = await liveFor(req.params.id, wrapped);
      const retention = await retentionDays();
      // Whether "Resume in Claude" can continue it from the scanned project
      // (#204): the same rule /api/launch enforces, served rather than copied
      // into the page. Re-checked at launch, since running can change.
      const scanId = String(req.query.scanId || '');
      const resume = scanId ? resumeRefusal(reader, projectFor(scanId), live) : { code: 'ESCANGONE', message: 'Scan the project first.' };
      const attach = attachRefusal(reader, scanId ? projectFor(scanId) : null, live);
      const card = sessionCard(reader.model, { size: reader.size, mtimeMs: reader.mtimeMs }, retention);
      applyName(card, await readName('claude', card.sessionId));
      res.json({
        ...sessionDetail(reader.model),
        card,
        live,
        health: computeHealth(reader.model, live, { mtimeMs: reader.mtimeMs, wrapped }),
        wrapped,
        activity: await subagentActivity(reader),
        aiSummary: await readAiSummary(req.params.id).catch(() => null),
        estimate: estimateSummary(reader.model),
        resume: resume ? { ok: false, ...resume } : { ok: true },
        attach: attach ? { ok: false, ...attach } : { ok: true },
      });
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/session/:id/turn/:n', async (req, res) => {
    try {
      const reader = await getReader(req.params.id);
      const n = Number(req.params.n);
      const t = reader.model.turns.find((x) => x.n === n);
      if (!t) return res.status(404).json({ message: 'No such turn.', code: 'ENOTURN' });
      return res.json({
        ...turnSummary(t),
        text: clip(t.text, MAX_TEXT_CHARS),
        textTruncated: t.text.length > MAX_TEXT_CHARS,
        responseText: clip(t.responseText, MAX_TEXT_CHARS),
        responseTruncated: t.responseText.length > MAX_TEXT_CHARS,
        toolCalls: t.tools.map((x) => ({ id: x.id, name: x.name, summary: x.summary, at: x.at, endAt: x.endAt, done: x.done, error: x.error })),
        subagents: reader.model.subagents.filter((s) => s.turn === n),
      });
    } catch (err) {
      return sendError(res, err);
    }
  });

  /** Prompts of a session whose transcript is gone, from history.jsonl. */
  app.get('/api/history/:id', async (req, res) => {
    const id = String(req.params.id || '');
    if (!SESSION_ID_RE.test(id)) return res.status(400).json({ message: 'Not a session id.', code: 'EBADREQUEST' });
    const prompts = (await readHistory()).filter((h) => h.sessionId === id).map((h) => ({ at: h.at, text: h.text }));
    if (!prompts.length) return res.status(404).json({ message: 'No history for that session.', code: 'ENOHISTORY' });
    return res.json({ sessionId: id, prompts });
  });

  /**
   * Live updates for one session, as Server-Sent Events over a fetch stream
   * (the token cannot ride in a query string; see /api/watch). Each update is
   * small state, not content: the client refetches the detail when lastAt moves.
   */
  app.get('/api/session/:id/stream', async (req, res) => {
    // The slot is checked and the disconnect noticed BEFORE the first await. A
    // client that gave up while the reader loaded otherwise left a slot taken
    // forever, with its poller running (shown in review: four early aborts,
    // then "Already following 4 sessions" with none open).
    if (streams.size >= MAX_STREAMS) {
      return res.status(429).json({ message: `Already following ${MAX_STREAMS} sessions. Close another LayerCake tab.`, code: 'ETOOMANY' });
    }
    // The slot is TAKEN here too, not only checked: opens arriving together
    // all passed a check whose slot was taken after the await (#30). Every
    // early exit below gives it back.
    const stream = { close: () => streams.delete(stream) };
    streams.add(stream);
    let gone = false;
    req.on('close', () => {
      gone = true;
    });
    let reader;
    try {
      reader = await getReader(req.params.id);
    } catch (err) {
      streams.delete(stream);
      return sendError(res, err);
    }
    if (gone) {
      streams.delete(stream);
      return undefined;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.flushHeaders();

    let lastKey = '';
    let closed = false;
    const tick = async () => {
      if (closed) return;
      try {
        await reader.refresh();
        const m = reader.model;
        const wrapped = wrappedView(reader);
        const live = await liveFor(reader.sessionId, wrapped);
        const health = computeHealth(m, live, { mtimeMs: reader.mtimeMs, wrapped });
        const update = {
          lastAt: m.lastAt,
          turns: m.turns.length,
          health,
          context: m.context,
          live: live ? { status: live.status, pid: live.pid } : null,
        };
        // A launched session changes without writing its transcript (a tool starts, a
        // permission prompt appears), so the hook activity is part of the key.
        // The reasons too: some change with time alone, the state unchanged
        // ("restarted moments ago" becoming "most likely stopped", #45).
        const key = JSON.stringify([update.lastAt, update.turns, health.state, health.reasons, live?.status || null, wrapped?.lastHookAt || null, wrapped?.statuslineAt || null]);
        if (key !== lastKey) {
          lastKey = key;
          if (!res.writableEnded) res.write(`event: update\ndata: ${JSON.stringify(update)}\n\n`);
        }
      } catch (err) {
        if (!res.writableEnded) res.write(`event: error\ndata: ${JSON.stringify({ message: err.message })}\n\n`);
      }
    };
    const poll = setInterval(tick, STREAM_POLL_MS);
    const keepalive = setInterval(() => {
      if (!res.writableEnded) res.write(': keepalive\n\n');
    }, STREAM_KEEPALIVE_MS);
    function close() {
      if (closed) return;
      closed = true;
      clearInterval(poll);
      clearInterval(keepalive);
      streams.delete(stream);
      if (!res.writableEnded) res.end();
    }
    stream.close = close;
    req.on('close', close);
    await tick();
    return undefined;
  });

  /** The one route that spends Claude usage; automatic naming has none (naming.js). One summary at a time. */
  app.post('/api/session/:id/summarize', async (req, res) => {
    if (summarizing) return res.status(409).json({ message: 'A summary is already running.', code: 'EBUSY' });
    // Taken before the first await: two requests arriving together would
    // otherwise both pass the check above and both run.
    summarizing = String(req.params.id);
    try {
      const reader = await getReader(req.params.id);
      const summary = await summarizeWithClaude(reader.model);
      return res.json(summary);
    } catch (err) {
      return res.status(err.status || 500).json({ message: err.message, ledger: err.ledger || null });
    } finally {
      summarizing = null;
    }
  });

  /** LayerCake's own Claude usage, kept apart from any session's. */
  app.get('/api/usage', async (req, res) => {
    try {
      // A "running" entry older than any run can last is a run LayerCake did
      // not see finish: it was stopped mid-run, and the usage is unknown (#3).
      const now = Date.now();
      const data = rootState(dataRoot);
      const entries = (data.error ? [] : await readLedger()).map((e) =>
        e?.status === 'running' && now - Date.parse(e.at) > RUN_TIMEOUT_MS + 60_000
          ? { ...e, status: 'interrupted', error: 'LayerCake stopped during this run, so its usage was never reported (it may have spent some).' }
          : e
      );
      const sum = (key) => entries.reduce((n, e) => n + (typeof e[key] === 'number' ? e[key] : 0), 0);
      res.json({
        dataRoot: data.root,
        dataRootError: data.error,
        entries: entries.slice(-200).reverse(),
        totals: {
          runs: entries.length,
          // The two things that spend (#221), counted apart.
          summaries: entries.filter((e) => e.feature !== 'session-name').length,
          names: entries.filter((e) => e.feature === 'session-name').length,
          failed: entries.filter((e) => !e.ok).length,
          interrupted: entries.filter((e) => e.status === 'interrupted').length,
          inputTokens: sum('inputTokens') + sum('cacheCreationTokens') + sum('cacheReadTokens'),
          outputTokens: sum('outputTokens'),
          costUSD: sum('costUSD'),
        },
      });
    } catch (err) {
      sendError(res, err);
    }
  });
}

// Exported for the CLI, which reads the same model without HTTP.
export { sessionDetail, turnSummary };
