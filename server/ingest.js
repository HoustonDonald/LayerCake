/**
 * Ingest for sessions LayerCake launched: the status line and the hooks that
 * launch.js put into that session's --settings post here.
 *
 *   POST /ingest/<launchId>/<secret>/statusline   status line JSON, answered with the line to print
 *   POST /ingest/<launchId>/<secret>/hook         hook JSON, answered 204 with an EMPTY body
 *
 * The empty body is the zero-token contract. Claude Code treats a 2xx with an
 * empty body as "success, no output", so nothing reaches Claude's context
 * (docs: hooks, "HTTP response handling"). A JSON body could add context or
 * block an action, which is why this module never sends one to a hook, on
 * any path, a failure included.
 *
 * Guards, because these routes are not under /api and so not behind the page
 * token or the origin guard:
 *  - the Host guard, which covers every route;
 *  - a per-launch secret in the path, compared in constant time;
 *  - no Origin header allowed: browsers always send one on a POST, Claude
 *    Code's HTTP client does not, so a web page cannot use these routes even
 *    with the secret.
 * A body is parsed only after those checks pass (#229).
 * What arrives is held in memory only, reduced to what the UI shows: tool
 * names and one-line summaries, never tool input or output bodies. For the
 * Castle (#159) each session also keeps a bounded ring of reduced records: the
 * file paths a call names, the first words of a shell command (for test and
 * build rules; never sent to the page), agent ids, and a verdict. The ring is
 * read only by castle.js and never served whole. The one thing written down is
 * which session ids a launch carried, since when, and which ended, so a
 * restart does not forget them (#24).
 *
 * State is kept per SESSION within a launch, not per launch (#22). One
 * terminal carries several session ids over its life: /clear starts a new
 * one, /resume switches to another. Launch-wide state showed the new
 * session's numbers, labelled exact, on the old one.
 *
 * Liveness is evidence, not memory (#31, #4). Claude Code's own pid file is
 * the first source (session-routes.js); this is the one used when there is
 * none. The launch's status line re-runs every STATUS_REFRESH_S seconds
 * (statusLine.refreshInterval, docs: status line), EXCEPT while a dialog such
 * as a permission prompt is open: the status line hides then, and its timer
 * stops with it (docs; #41). So a session reports "running" while it has
 * reported within REPORT_WINDOW_MS, or while a wait (a prompt it is showing)
 * or a tool is open. Past that, silence reads as "no report since ...",
 * never as running forever.
 */

import crypto from 'node:crypto';
import path from 'node:path';

import { listLaunchRecords, readLaunch, updateLaunchRecord } from './appdata.js';
import { samePathKey } from './paths.js';
import { SESSION_ID_RE } from './sessions.js';
import { bindTerminalSession } from './terminal.js';
import { toolSummary, toolTargets, toolVerdict, writeTypeOf } from './transcript.js';
import { formatClaudeHud, hudLayout, LEGACY_CLAUDE_HUD } from '../shared/hud.js';

/** How often a launched session's status line re-runs, in seconds; launch.js puts it in the settings. */
export const STATUS_REFRESH_S = 15;
/**
 * Silence longer than this means the session is not running: three missed
 * refreshes. LAYERCAKE_REPORT_WINDOW_MS shortens it for smoke only.
 */
const REPORT_WINDOW_MS = Number(process.env.LAYERCAKE_REPORT_WINDOW_MS) || STATUS_REFRESH_S * 3 * 1000;

const MAX_EVENTS = 200;
const PREVIEW_CHARS = 200;
/** Sessions remembered per launch; past this the oldest ended ones go (#39). */
const MAX_SESSIONS = 200;
/**
 * A status line landing this soon after its own session's SessionEnd was
 * already in flight (a spawned shell plus curl, against a direct post), so it
 * does not revive the session (#44).
 */
const REVIVE_GRACE_MS = 3000;

/** launchId -> launch. Populated by launch.js and, at startup, from app data. */
const launches = new Map();

/** Hook and status line bodies are untrusted: only strings are read as text (#33). */
const str = (v) => (typeof v === 'string' ? v : '');

function clip(text, max = PREVIEW_CHARS) {
  const s = str(text);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function blankSession(since = null) {
  return {
    // When this launch first carried the session: persisted, and the tie key
    // for a session found in two launches after a restart (#35).
    since,
    statusline: null,
    statuslineAt: null,
    lastHookAt: null,
    // Last post of any kind: liveness, and the launch that holds the session now.
    lastSeenAt: null,
    events: [],
    waiting: null,
    // null until a prompt, a tool call or a turn's end has been reported.
    turnOpen: null,
    turnAt: null,
    running: new Map(),
    toolFailures: 0,
    instructionsLoaded: [],
    // No prototype: an event named "constructor" is a count, not Object (#48).
    hookCounts: Object.create(null),
    ended: false,
    endReason: null,
    endedAt: null,
    // Reduced records for the Castle (#159), oldest first, at most MAX_CASTLE_RECORDS.
    castle: [],
  };
}

/** Records kept per session for the Castle; past this the oldest go (the transcript backfills them). */
const MAX_CASTLE_RECORDS = 2000;
/** The hook events the Castle reads. Everything else stays out of the ring. */
const CASTLE_EVENTS = new Set([
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'PermissionDenied',
  'UserPromptSubmit',
  'Stop',
  'StopFailure',
  'SubagentStart',
  'SubagentStop',
  'PreCompact',
  'PostCompact',
  'SessionEnd',
]);
/**
 * An agent id from a hook is only ever a key, never part of a path, so any
 * short token is kept. Its format is not documented (#159 measures it).
 */
const AGENT_REF_RE = /^[A-Za-z0-9_-]{1,64}$/;
const castleListeners = new Set();
const turnEndListeners = new Set();

/**
 * Called with { tool, sessionId } when a session reports that its main agent
 * finished a turn (the Stop hook): automatic naming's only trigger (#221). Not
 * a subagent's stop, a failed stop or a Codex interrupt: none of those is a
 * completed turn.
 */
export function onTurnEnd(listener) {
  turnEndListeners.add(listener);
  return () => turnEndListeners.delete(listener);
}

function turnEnded(tool, sessionId, body) {
  if (str(body.hook_event_name) !== 'Stop' || str(body.agent_id)) return;
  for (const listener of turnEndListeners) {
    try {
      listener({ tool, sessionId });
    } catch {
      /* a listener's failure never reaches the hook */
    }
  }
}

/** True while a session's own reports say a turn is open: a reply may still be streaming. */
export function turnOpenFor(tool, sessionId) {
  return sessionFor(tool === 'codex' ? `codex:${sessionId}` : sessionId)?.s.turnOpen === true;
}

/** Called with a session id each time a Castle record is kept; castle.js schedules its push. */
export function onCastleRecord(listener) {
  castleListeners.add(listener);
  return () => castleListeners.delete(listener);
}

/**
 * Reduces one hook post to what the Castle needs and appends it to the
 * session's ring. Strings only (#33); no input or output body is kept. No
 * matching and no await: this runs before the hook is answered.
 */
function keepForCastle(s, sessionId, h, at) {
  const event = str(h.hook_event_name);
  if (!CASTLE_EVENTS.has(event)) return;
  const tool = str(h.tool_name);
  const record = {
    at,
    event,
    tool: clip(tool, 120) || null,
    toolUseId: clip(str(h.tool_use_id), 80) || null,
    agentId: AGENT_REF_RE.test(str(h.agent_id)) ? h.agent_id : null,
    agentType: clip(str(h.agent_type), 80) || null,
    summary: tool ? toolSummary(tool, h.tool_input) : '',
    targets: tool ? toolTargets(tool, h.tool_input, str(h.cwd)) : null,
    verdict: null,
    writeType: null,
  };
  if (event === 'PostToolUse') {
    const response = h.tool_response && typeof h.tool_response === 'object' ? h.tool_response : {};
    record.verdict = toolVerdict({ isError: false, interrupted: response.interrupted === true });
    record.writeType = writeTypeOf(response);
  } else if (event === 'PostToolUseFailure') {
    // PostToolUseFailure fires only for a tool that started executing (docs: hooks).
    record.verdict = toolVerdict({ isError: true, text: str(h.error), interrupted: h.is_interrupt === true, ran: true });
  } else if (event === 'PermissionDenied') {
    record.verdict = { ok: null, reason: 'denied' };
  } else if (event === 'PreCompact') {
    // What started it, for the Scribe's hover card: /compact, or a full context (docs: hooks).
    const trigger = str(h.trigger);
    record.trigger = trigger === 'manual' || trigger === 'auto' ? trigger : null;
  }
  appendCastle(s, sessionId, record);
}

function appendCastle(s, sessionId, record) {
  s.castle.push(record);
  if (s.castle.length > MAX_CASTLE_RECORDS) s.castle.shift();
  for (const listener of castleListeners) {
    try {
      listener(sessionId);
    } catch {
      /* a viewer's failure never reaches the hook */
    }
  }
}

/**
 * A session's Castle records and the folder its launch runs in, from the
 * launch that holds it now. Null when no launch carries it. Liveness and a
 * pending wait come from wrappedFor, as for the session view.
 */
export function castleFeed(sessionId) {
  const found = sessionFor(sessionId);
  if (!found) return null;
  const { l, s } = found;
  return { launchDir: l.dir, launchId: l.id, provider: l.provider, records: s.castle.slice(), ended: s.ended };
}

function blank(record, restored) {
  const ended = record.ended && typeof record.ended === 'object' ? record.ended : {};
  const since = record.since && typeof record.since === 'object' ? record.since : {};
  const ids = Array.isArray(record.sessionIds) ? record.sessionIds : [record.sessionId];
  const sessions = new Map();
  for (const id of ids.filter((x) => SESSION_ID_RE.test(str(x)))) {
    // A record from before `since` existed: the launch's own time is the best known.
    const s = blankSession(str(since[id]) || str(record.createdAt) || null);
    if (Object.hasOwn(ended, id)) {
      s.ended = true;
      s.endReason = str(ended[id]) || null;
    }
    sessions.set(record.provider === 'codex' ? `codex:${id}` : id, s);
  }
  return {
    id: record.id,
    secret: record.secret,
    dir: record.dir,
    sessionId: record.sessionId,
    provider: record.provider || 'claude',
    hud: record.hud ? hudLayout('claude', record.hud) : null,
    createdAt: record.createdAt,
    sessions,
    // Restored from disk after a restart: what the hooks said before is gone.
    restored,
    registeredAt: new Date().toISOString(),
    persisting: Promise.resolve(),
    persistError: null,
  };
}

/** Registers a launch so its ingest is accepted. Idempotent for a known id. */
export function registerLaunch(record, { restored = false } = {}) {
  if (!launches.has(record.id)) launches.set(record.id, blank(record, restored));
  return launches.get(record.id);
}

/**
 * Marks every session of a launch ended, because the embedded terminal that
 * ran it has exited (#205). The process LayerCake started is gone, which is
 * evidence, not memory; without this a session killed with a wait or a tool
 * open, or inside the report window, would keep reading as running, and the
 * resume guard would refuse the hand-off that follows the kill. A later
 * report (the user resumed it elsewhere) revives it as after any end.
 */
export function endLaunchSessions(id, reason) {
  const l = launches.get(id);
  if (!l) return;
  const at = new Date().toISOString();
  let changed = false;
  for (const s of l.sessions.values()) {
    if (s.ended) continue;
    s.ended = true;
    s.endReason = reason;
    s.endedAt = at;
    s.waiting = null;
    s.running.clear();
    changed = true;
  }
  // Codex launches are memory only: there is no record to rewrite.
  if (changed && l.provider !== 'codex') persist(l);
}

/**
 * What a Codex launch's hooks last said of one chat, for its terminal tab
 * (#207), or null when that chat has not reported. Times only: no tool input.
 */
export function codexActivity(launchId, sessionId) {
  const s = launches.get(launchId)?.sessions.get(`codex:${sessionId}`);
  if (!s) return null;
  let pendingSince = null;
  for (const t of s.running.values()) if (!pendingSince || t.at < pendingSince) pendingSince = t.at;
  return { ended: s.ended, turnOpen: s.turnOpen, turnAt: s.turnAt, pendingSince };
}

export function unregisterCodexLaunch(id) {
  if (launches.get(id)?.provider === 'codex') launches.delete(id);
}

/** Loads every launch record from app data, so a restart does not forget its launches (#24). */
export async function restoreLaunches() {
  for (const record of await listLaunchRecords()) registerLaunch(record, { restored: true });
}

function latest(values) {
  return values.filter(Boolean).sort().pop() || null;
}

export function listLaunches() {
  return [...launches.values()].map((l) => {
    const sessions = [...l.sessions.entries()];
    return {
      id: l.id,
      provider: l.provider,
      dir: l.dir,
      createdAt: l.createdAt,
      sessionIds: sessions.map(([id]) => id),
      sessions: sessions.map(([id, s]) => ({ id, ended: s.ended, endReason: s.endReason, lastSeenAt: s.lastSeenAt })),
      statuslineAt: latest(sessions.map(([, s]) => s.statuslineAt)),
      lastHookAt: latest(sessions.map(([, s]) => s.lastHookAt)),
      persistError: l.persistError,
    };
  });
}

/**
 * The launch that holds a session now, with that session's state. A session
 * /resume'd into another launch appears in both: the one that heard from it
 * last wins, and after a restart, when nothing has been heard yet, the one
 * that started carrying it last (#35).
 */
function sessionFor(sessionId) {
  let best = null;
  for (const l of launches.values()) {
    const s = l.sessions.get(sessionId);
    if (!s) continue;
    // Compared as a pair, not one joined string: a missing lastSeenAt must
    // lose to any real one, and '|' sorts after every digit.
    const seen = s.lastSeenAt || '';
    const since = s.since || '';
    if (!best || seen > best.seen || (seen === best.seen && since > best.since)) best = { l, s, seen, since };
  }
  return best;
}

function secretMatches(expected, supplied) {
  const a = Buffer.from(str(supplied));
  const b = Buffer.from(str(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The line Claude Code prints under its prompt for a launched session. */
function statusText(s, launch, req) {
  const dimension = (header, psHeader, fallback) => {
    for (const name of [header, psHeader]) {
      const value = Number(req.get(name));
      if (Number.isInteger(value) && value >= 1 && value <= 10000) return value;
    }
    return fallback;
  };
  return formatClaudeHud(s, launch.hud || LEGACY_CLAUDE_HUD, {
    columns: dimension('X-LayerCake-Columns', 'X-LayerCake-PsColumns', 80),
    lines: dimension('X-LayerCake-Lines', 'X-LayerCake-PsLines', 24),
  }).text;
}

/** The subset of the status line JSON kept and shown: numbers and short strings only. */
function keepStatusline(s) {
  const obj = (v) => (v && typeof v === 'object' ? v : null);
  const cost = obj(s.cost);
  const cw = obj(s.context_window);
  const pc = obj(s.prompt_cache);
  const rl = obj(s.rate_limits);
  return {
    sessionId: str(s.session_id) || null,
    model: obj(s.model) ? { id: str(s.model.id) || null, name: str(s.model.display_name) || null } : null,
    version: str(s.version) || null,
    outputStyle: str(s.output_style?.name) || null,
    effort: str(s.effort?.level) || null,
    thinking: typeof s.thinking?.enabled === 'boolean' ? s.thinking.enabled : null,
    cost: cost
      ? {
          totalUSD: num(cost.total_cost_usd),
          durationMs: num(cost.total_duration_ms),
          apiDurationMs: num(cost.total_api_duration_ms),
          linesAdded: num(cost.total_lines_added),
          linesRemoved: num(cost.total_lines_removed),
        }
      : null,
    context: cw ? { usedPercentage: num(cw.used_percentage), windowTokens: num(cw.context_window_size), current: obj(cw.current_usage) } : null,
    rateLimits: rl
      ? Object.fromEntries(
          ['five_hour', 'seven_day']
            .filter((k) => obj(rl[k]))
            .map((k) => [k, { usedPercentage: num(rl[k].used_percentage), resetsAt: num(rl[k].resets_at) ?? (str(rl[k].resets_at) || null) }])
        )
      : null,
    promptCache: pc
      ? { warm: typeof pc.warm === 'boolean' ? pc.warm : null, expiresAt: num(pc.expires_at) ?? (str(pc.expires_at) || null), hitRatio: num(pc.hit_ratio), ttl: num(pc.ttl) ?? (str(pc.ttl) || null) }
      : null,
    worktree: str(s.worktree?.name) || null,
  };
}

/** Notification types that mean Claude is waiting on the user (docs: hooks, Notification). */
const WAITING_NOTIFICATIONS = new Set([
  'permission_prompt',
  'idle_prompt',
  'elicitation_dialog',
  'elicitation_url_dialog',
  'agent_needs_input',
  'quota_auto_resume_stale',
]);
const PERMISSION_WAITS = new Set(['permission', 'permission_prompt']);
/** Events that mean Claude is moving again, so a pending "waiting" is over. */
const RESUMING = new Set(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'StopFailure', 'SessionEnd']);
/**
 * Posts that prove an ended session is active again (/resume back into it).
 * Not Notification or InstructionsLoaded: those are async and can land after
 * the SessionEnd they belong before (#36).
 */
const REVIVING = new Set(['UserPromptSubmit', 'PreToolUse']);

/**
 * The tool a permission prompt is for. PermissionRequest carries no
 * tool_use_id (docs), but PreToolUse runs before the permission check, so it
 * is the latest running tool of that name. An inference, used only to let the
 * transcript end the wait once that tool has a result.
 */
function pendingToolId(s, toolName) {
  let found = null;
  for (const [id, t] of s.running) if (!toolName || t.name === toolName) found = id;
  return found;
}

/** At most this many distinct event names are counted; Claude Code has about 25 (#196). */
const MAX_EVENT_NAMES = 64;
/** A tool call started and never reported finished stays listed; past this many, the oldest goes (#196). */
const MAX_RUNNING = 200;
/** A Windows path is at most 32,767 characters; one in a hook post is clipped well below that (#196). */
const MAX_PATH_CHARS = 1024;

/** Records a turn opening or closing, keeping the time of the change, not of each event. */
function noteTurn(s, open, at) {
  if (s.turnOpen === open) return;
  s.turnOpen = open;
  s.turnAt = at;
}

function applyHook(s, h, at) {
  // Every field kept is bounded: a post carries the launch's secret, but its
  // body is still untrusted, and 40 posts of 4 MB paths once grew the heap by
  // 158 MB (#196).
  const event = clip(str(h.hook_event_name), 60) || 'unknown';
  const tool = clip(str(h.tool_name), 120);
  const toolUseId = clip(str(h.tool_use_id), 80);
  s.lastHookAt = at;
  if (event in s.hookCounts || Object.keys(s.hookCounts).length < MAX_EVENT_NAMES) s.hookCounts[event] = (s.hookCounts[event] || 0) + 1;
  if (RESUMING.has(event)) s.waiting = null;
  // Whether a turn is open, for a terminal tab's working/idle (#207): a
  // prompt or a tool call opens it, the turn's end closes it. An interrupt
  // (Esc) fires no Stop, so the idle notice that follows closes it too.
  if (event === 'UserPromptSubmit' || event === 'PreToolUse' || event === 'PostToolUse') noteTurn(s, true, at);
  else if (event === 'Stop' || event === 'StopFailure' || event === 'SessionEnd' || (event === 'Notification' && str(h.notification_type) === 'idle_prompt')) noteTurn(s, false, at);

  const summary = tool ? toolSummary(tool, h.tool_input) : '';
  if (event === 'PreToolUse' && toolUseId) {
    s.running.set(toolUseId, { name: tool, summary, at });
    if (s.running.size > MAX_RUNNING) s.running.delete(s.running.keys().next().value);
  } else if ((event === 'PostToolUse' || event === 'PostToolUseFailure' || event === 'PermissionDenied') && toolUseId) {
    s.running.delete(toolUseId);
    if (event === 'PostToolUseFailure') s.toolFailures += 1;
  } else if (event === 'UserPromptSubmit' || event === 'Stop' || event === 'StopFailure' || event === 'SessionEnd') {
    // A new prompt means every earlier tool finished or was interrupted: Esc
    // on a running tool fires neither PostToolUse nor PostToolUseFailure, and
    // Stop does not run on an interrupt (docs: hooks) (#23).
    s.running.clear();
  }
  const notification = str(h.notification_type);
  if (event === 'Notification' && WAITING_NOTIFICATIONS.has(notification)) {
    s.waiting = {
      kind: notification,
      message: clip(h.message) || clip(h.title),
      at,
      toolUseId: notification === 'permission_prompt' ? pendingToolId(s, null) : null,
    };
  }
  if (event === 'PermissionRequest') {
    s.waiting = {
      kind: 'permission',
      message: `Permission to use ${tool || 'a tool'}${summary ? `: ${summary}` : ''}`,
      at,
      toolUseId: pendingToolId(s, tool || null),
    };
  }
  if (event === 'InstructionsLoaded' && str(h.file_path)) {
    s.instructionsLoaded.push({
      path: clip(str(h.file_path), MAX_PATH_CHARS),
      memoryType: clip(str(h.memory_type), 60) || null,
      reason: clip(str(h.load_reason), 60) || null,
      trigger: clip(str(h.trigger_file_path), MAX_PATH_CHARS) || null,
      parent: clip(str(h.parent_file_path), MAX_PATH_CHARS) || null,
      at,
    });
    if (s.instructionsLoaded.length > MAX_EVENTS) s.instructionsLoaded.shift();
  }

  s.events.push({
    at,
    event: clip(event, 60),
    tool: clip(tool, 120) || null,
    summary: clip(summary),
    detail: clip(notification || str(h.load_reason) || str(h.reason) || str(h.error) || str(h.agent_type) || str(h.trigger)),
  });
  if (s.events.length > MAX_EVENTS) s.events.shift();
}

/**
 * What the session routes and health need for a launched session, or null.
 * `toolDone(id)`, when given, says whether the transcript already holds that
 * tool's result: the evidence that ends a tool Claude Code never reported
 * finishing (Esc, a denied permission), and a permission wait whose tool has
 * since run (#23).
 */
export function wrappedFor(sessionId, { toolDone = () => false, now = Date.now() } = {}) {
  const found = sessionFor(sessionId);
  if (!found) return null;
  const { l, s } = found;
  const running = [...s.running.entries()].filter(([id]) => !toolDone(id)).map(([id, t]) => ({ id, ...t }));
  const waiting = s.waiting && !(s.waiting.toolUseId && toolDone(s.waiting.toolUseId)) ? s.waiting : null;
  const recent = Boolean(s.lastSeenAt) && now - Date.parse(s.lastSeenAt) <= REPORT_WINDOW_MS;
  // A dialog silences the status line (#41): an open wait or a tool in flight
  // is itself evidence the session was alive when it went quiet.
  const reporting = !s.ended && Boolean(s.lastSeenAt) && (recent || Boolean(waiting) || running.length > 0);
  return {
    launchId: l.id,
    launchedAt: l.createdAt,
    ended: s.ended,
    endReason: s.endReason,
    // Reporting: running, as far as the reports go. Not ended and not
    // reporting is `quiet`, for one of three reasons the UI names:
    //   never reported, fresh launch -> the channels are blocked (#42)
    //   restored, not heard from     -> LayerCake restarted
    //   heard from, silent since     -> it most likely stopped
    reporting,
    quiet: !s.ended && !reporting,
    neverReported: !s.lastSeenAt && !l.restored,
    restored: l.restored,
    registeredAt: l.registeredAt,
    lastSeenAt: s.lastSeenAt,
    reportWindowS: Math.round(REPORT_WINDOW_MS / 1000),
    refreshS: STATUS_REFRESH_S,
    statusline: s.statusline,
    statuslineAt: s.statuslineAt,
    lastHookAt: s.lastHookAt,
    waiting: waiting && { ...waiting, permission: PERMISSION_WAITS.has(waiting.kind) },
    turnOpen: s.turnOpen,
    turnAt: s.turnAt,
    running,
    toolFailures: s.toolFailures,
    instructionsLoaded: s.instructionsLoaded,
    hookCounts: s.hookCounts,
    events: s.events.slice(-40),
    persistError: l.persistError,
  };
}


/**
 * Writes which session ids the launch carried, since when, and which ended.
 * Chained, so two posts close together cannot land their writes out of order.
 * The transient Windows refusal (a reader holding the file) is retried inside
 * atomicWrite (#49); a failure that outlasts that is kept, shown in the
 * session view, and retried on the next post (#34). It never reaches the
 * answer: the hook was answered already.
 */
function persist(l) {
  const ended = {};
  const since = {};
  for (const [id, s] of l.sessions) {
    if (s.ended) ended[id] = s.endReason || 'unknown';
    if (s.since) since[id] = s.since;
  }
  const record = {
    id: l.id,
    secret: l.secret,
    dir: l.dir,
    sessionId: l.sessionId,
    createdAt: l.createdAt,
    provider: l.provider,
    ...(l.hud ? { hud: l.hud } : {}),
    sessionIds: [...l.sessions.keys()],
    ended,
    since,
  };
  l.persisting = l.persisting
    .then(() => updateLaunchRecord(record))
    .then(() => {
      l.persistError = null;
    })
    .catch((err) => {
      l.persistError = str(err?.message) || 'write failed';
    });
  return l.persisting;
}

/** Keeps a launch's session list bounded: oldest ended sessions go first (#39). */
function trimSessions(l) {
  if (l.sessions.size <= MAX_SESSIONS) return;
  const ended = [...l.sessions.entries()].filter(([, s]) => s.ended).sort((a, b) => str(a[1].since).localeCompare(str(b[1].since)));
  for (const [id] of ended) {
    if (l.sessions.size <= MAX_SESSIONS) break;
    l.sessions.delete(id);
  }
}

/**
 * Applies one post. Returns the status line text for a status line post.
 * A post without a valid session id is answered but changes nothing: after a
 * restart there is no "current" session it could safely belong to (#37).
 */
function applyPost(l, kind, body, at) {
  const id = SESSION_ID_RE.test(str(body.session_id)) ? body.session_id : null;
  if (!id) return;
  let changed = false;
  let s = l.sessions.get(id);
  if (!s) {
    s = blankSession(at);
    l.sessions.set(id, s);
    trimSessions(l);
    changed = true;
  }
  s.lastSeenAt = at;
  const event = kind === 'hook' ? str(body.hook_event_name) : '';
  const lateStatusline = kind === 'statusline' && s.endedAt && Date.parse(at) - Date.parse(s.endedAt) < REVIVE_GRACE_MS;
  if (s.ended && (REVIVING.has(event) || (kind === 'statusline' && !lateStatusline))) {
    // Active again after an end: /resume back into this session. It is taken
    // on again now, which is what the restart tie-break needs to know (#47).
    s.ended = false;
    s.endReason = null;
    s.endedAt = null;
    s.since = at;
    changed = true;
  }
  if (kind === 'statusline') {
    s.statusline = keepStatusline(body);
    s.statuslineAt = at;
  } else {
    applyHook(s, body, at);
    if (event === 'SessionEnd') {
      s.ended = true;
      s.endReason = clip(body.reason, 40) || null;
      s.endedAt = at;
      changed = true;
    }
  }
  if (changed || l.persistError) persist(l);
  if (event !== 'SessionEnd') bindTerminalSession(l.id, id, kind === 'statusline' || event === 'SessionStart');
  if (kind === 'hook') {
    turnEnded('claude', id, body);
    try {
      keepForCastle(s, id, body, at);
    } catch {
      // The Castle is a viewer: a record it could not keep must never cost the
      // session's own state above, or the empty answer below.
    }
  }
}

function codexVerdict(tool, response) {
  const summary = typeof response === 'string' ? response.slice(0, 2000) : str(response?.output).slice(0, 2000);
  const recordedExit = response?.exit_code ?? response?.exitCode;
  const exitLine = /^(?:Process exited with code\s+|Exit code:\s*)(-?\d+)\s*$/m.exec(summary);
  const exitCode = Number.isInteger(recordedExit) ? recordedExit : exitLine ? Number(exitLine[1]) : null;
  if (exitCode !== null) return { ok: exitCode === 0, exitCode };
  if (tool === 'apply_patch' && /^Success\. Updated the following files:/m.test(summary)) return { ok: true, exitCode: null };
  if (response?.isError === true) return { ok: false, exitCode: null };
  return { ok: null, reason: 'Codex supplied no verified result' };
}

function applyCodexPost(l, body, at) {
  const rawId = str(body.session_id).toLowerCase();
  const cwd = str(body.cwd);
  if (!SESSION_ID_RE.test(rawId) || !path.isAbsolute(cwd) || samePathKey(cwd) !== samePathKey(l.dir)) return;
  const id = `codex:${rawId}`;
  let event = str(body.hook_event_name);
  const started = event === 'SessionStart';
  if (!started && event !== 'Interrupt' && !CASTLE_EVENTS.has(event)) return;
  let s = l.sessions.get(id);
  if (!s) {
    if (l.sessions.size >= MAX_SESSIONS) return;
    s = blankSession(at);
    l.sessions.set(id, s);
  }
  s.lastSeenAt = at;
  s.lastHookAt = at;
  if (started) {
    s.ended = false;
    s.endedAt = null;
    bindTerminalSession(l.id, rawId, true);
    appendCastle(s, id, { at, event: 'SessionStart' });
    return;
  }
  if (event !== 'SessionEnd') bindTerminalSession(l.id, rawId);
  // Read from the post itself: an Interrupt is renamed Stop below, and is not a completed turn.
  turnEnded('codex', rawId, body);
  if (event === 'SessionEnd') {
    s.ended = true;
    s.endedAt = at;
  }
  if (event === 'Interrupt') event = 'Stop';
  const tool = clip(body.tool_name, 100);
  const callId = clip(body.tool_use_id, 100);
  if ((event === 'PreToolUse' || event === 'PostToolUse') && !callId) return;
  // For a terminal tab's state (#207). Codex reports no approval prompt, so a
  // call that started and has not finished is all that is known of one.
  if (event === 'UserPromptSubmit' || event === 'PreToolUse' || event === 'PostToolUse') noteTurn(s, true, at);
  else if (event === 'Stop' || event === 'SessionEnd') noteTurn(s, false, at);
  if (event === 'PreToolUse') {
    s.running.set(callId, { name: tool, summary: '', at });
    if (s.running.size > MAX_RUNNING) s.running.delete(s.running.keys().next().value);
  } else if (event === 'PostToolUse') s.running.delete(callId);
  else if (event === 'UserPromptSubmit' || event === 'Stop' || event === 'SessionEnd') s.running.clear();
  const input = body.tool_input && typeof body.tool_input === 'object' ? body.tool_input : {};
  const shell = tool === 'Bash' || tool === 'PowerShell' || tool === 'exec_command';
  const normalizedTool = shell ? 'Bash' : tool === 'apply_patch' ? 'Edit' : tool;
  const command = str(input.command);
  const workdir = str(input.workdir) || cwd;
  const targets = toolTargets(normalizedTool, input, workdir);
  // Test proof must come from this checkout. Treat explicit changes of cwd
  // inside a shell command as unknown rather than awarding proof here.
  if (shell && (samePathKey(workdir) !== samePathKey(cwd) || /\b(?:cd|pushd|set-location)\b/i.test(command))) targets.heads = [];
  if (tool === 'apply_patch') {
    for (const match of command.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)) {
      const name = match[1].trim();
      if (name && name.length < 1024) targets.paths.push(path.resolve(cwd, name));
      if (targets.paths.length >= 16) break;
    }
  }
  appendCastle(s, id, {
    at, event, tool: normalizedTool || null, toolUseId: callId ? `${id}:${callId}` : null,
    agentId: AGENT_REF_RE.test(str(body.agent_id)) ? `${id}:${body.agent_id}` : null,
    agentType: clip(body.agent_type, 80) || null,
    summary: shell ? 'Shell command' : tool === 'apply_patch' ? 'Apply patch' : normalizedTool,
    targets, verdict: event === 'PostToolUse' ? codexVerdict(tool, body.tool_response) : null,
    trigger: body.trigger === 'auto' || body.trigger === 'manual' ? body.trigger : null,
  });
}

/**
 * `parseBody` is the JSON body parser. It runs only after the checks that need
 * no body (no Origin, a known launch, its secret, a known kind), so a caller
 * without the secret is refused before its body is read (#229).
 */
export function registerIngestRoutes(app, parseBody) {
  restoreLaunches().catch(() => {
    /* unreadable app data: launches load one by one as they post, below */
  });

  const authenticate = async (req, res, next) => {
    const kind = req.params.kind;
    try {
      if (req.get('origin')) return res.status(403).end();
      let l = launches.get(req.params.id);
      if (!l) {
        // Not restored at startup (written since, or the restore failed): the record on disk still holds its secret.
        const record = await readLaunch(req.params.id).catch(() => null);
        if (record) l = registerLaunch(record, { restored: true });
      }
      if (!l) return res.status(404).end();
      if (!secretMatches(l.secret, req.params.secret)) return res.status(403).end();
      if (kind !== 'statusline' && kind !== 'hook') return res.status(404).end();
      res.locals.launch = l;
      return next();
    } catch {
      // Errors are values, as in the handler below (#33).
      if (!res.headersSent) res.status(kind === 'statusline' ? 200 : 204).end();
      return undefined;
    }
  };

  app.post('/ingest/:id/:secret/:kind', authenticate, parseBody, async (req, res) => {
    const kind = req.params.kind;
    const l = res.locals.launch;
    try {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      if (l.provider === 'codex') {
        if (kind !== 'hook') return res.status(404).end();
        applyCodexPost(l, body, new Date().toISOString());
        return res.status(204).end();
      }
      applyPost(l, kind, body, new Date().toISOString());
      if (kind === 'statusline') return res.type('text').send(statusText(body, l, req));
      // Empty on purpose: see the zero-token contract at the top of this file.
      return res.status(204).end();
    } catch {
      // Errors are values: a malformed body must not take the server down
      // (Express 4 does not catch a rejected async handler, and Node exits on
      // it), and a hook still gets an empty answer (#33).
      if (!res.headersSent) res.status(kind === 'statusline' ? 200 : 204).end();
      return undefined;
    }
  });
}
