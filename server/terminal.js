/* global __LAYERCAKE_PTY_FILES__, __LAYERCAKE_PTY_VERSION__ */

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { getAsset, isSea } from 'node:sea';
import path from 'node:path';

import { installTerminalRuntime } from './appdata.js';
import { readGitState } from './gitstate.js';
import { isValidManual, setManualName } from './names.js';
import { acquireToolUse } from './tool-use.js';

const MAX_ACTIVE = 16;
const MAX_FINISHED = 8;
const MAX_OUTPUT = 256 * 1024;
const terminals = new Map();
const reserved = new Set();
let ptyModule;
let shuttingDown = false;
// A small number per terminal, in start order, that the page turns into its tab colour (#207).
let nextColor = 0;

function problem(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}

async function loadPty() {
  if (process.platform !== 'win32') throw new Error('Windows ConPTY is required.');
  if (isSea()) {
    const files = __LAYERCAKE_PTY_FILES__.map((name) => [name, Buffer.from(getAsset(`terminal-runtime/${name}`))]);
    const dir = await installTerminalRuntime(__LAYERCAKE_PTY_VERSION__, files);
    const entry = path.join(dir, 'lib', 'index.js');
    return createRequire(entry)(entry);
  }
  return import('node-pty');
}

function view(t) {
  const { id, tool, cwd, name, sessionId, startedAt, exitCode, launchId, reportsActivity, activitySeen, branch, lastOutputAt, keep, color } = t;
  return { id, tool, cwd, name, sessionId, startedAt, exitCode, launchId, reportsActivity, activitySeen, branch, lastOutputAt, keep, color, running: !t.finished };
}

export function listTerminals() {
  return [...terminals.values()].map(view).reverse();
}

function send(t, event, payload) {
  for (const listener of t.listeners) listener(event, payload);
}

function forgetFinished() {
  const finished = [...terminals.values()].filter((t) => t.finished);
  for (const t of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED))) {
    t.controller?.replace();
    t.dispose?.();
    terminals.delete(t.id);
  }
}

/**
 * Prepare and spawn under a reservation so two Resume clicks cannot open the
 * same chat. `providerSource` is what a resumed Codex thread already offers as
 * a name; a Claude Code transcript is read as needed.
 */
export async function startTerminal({ tool, cwd, resume, prepare, providerSource = null }) {
  const key = resume ? `${tool}:${resume}` : randomUUID();
  if (reserved.has(key) || (resume && [...terminals.values()].some((t) => !t.finished && t.tool === tool && t.sessionId === resume))) {
    throw problem('This chat already has an open terminal.', 409, 'ERUNNING');
  }
  if (shuttingDown || reserved.size + [...terminals.values()].filter((t) => !t.finished).length >= MAX_ACTIVE) {
    throw problem('Close an embedded terminal before opening another.', 409, 'ETERMINALLIMIT');
  }
  const releaseTool = acquireToolUse(tool);
  reserved.add(key);
  try {
    let driver;
    try {
      ptyModule ??= loadPty().catch((error) => { ptyModule = null; throw error; });
      driver = await ptyModule;
    } catch {
      throw problem('Embedded terminal unavailable. Open the session in Windows Terminal instead.', 503, 'ENOPTY');
    }
    const plan = await prepare();
    const [exe, ...args] = plan.program;
    if (shuttingDown) {
      plan.dispose?.();
      throw problem('LayerCake is closing.', 503, 'ETERMINALCLOSED');
    }
    let pty;
    try {
      // A launcher's NO_COLOR also suppresses interactive CLI styling (#216),
      // even with TERM/COLORTERM set. Drop only that inherited flag; explicit
      // per-launch overrides still take precedence below.
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'NO_COLOR'));
      // Use the bundled ConPTY implementation. The alternative Windows
      // backend forks a Node helper via process.execPath, which in SEA is us.
      pty = driver.spawn(exe, args, { cwd, env: { ...env, ...plan.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
        cols: 100, rows: 28, useConpty: true, useConptyDll: true });
    } catch {
      plan.dispose?.();
      throw problem('Windows could not start this CLI in the embedded terminal.', 503, 'ENOPTY');
    }
    const t = {
      // `name` is the resolved name of the chat in this terminal now (names.js),
      // filled in by session-routes.js. `pendingName` is one typed before the
      // chat had an id to save it under.
      id: randomUUID(), tool, cwd, name: null, pendingName: null, providerSource, sessionId: plan.sessionId || resume || null, startedAt: new Date().toISOString(),
      launchId: plan.launchId || null, reportsActivity: Boolean(plan.reportsActivity),
      pty, output: '', listeners: new Set(), finished: false, exitCode: null, closing: false,
      controller: null, attached: false, branch: null,
      activitySeen: false, dispose: plan.dispose, ended: plan.ended, exited: null, markExited: null,
      lastOutputAt: null,
      // "Keep on close" (#205): the user's mark that this session should move
      // to Windows Terminal when LayerCake closes. Memory only, like the terminal.
      keep: false,
      color: nextColor++ % 8,
    };
    t.exited = new Promise((resolve) => { t.markExited = resolve; });
    terminals.set(t.id, t);
    readGitState(cwd).then((git) => {
      t.branch = git.branch || git.detached || null;
      send(t, 'state', view(t));
    }).catch(() => {});
    pty.onData((data) => {
      t.output = (t.output + data).slice(-MAX_OUTPUT);
      // When it last printed: a tab reads a quiet Codex terminal with a call
      // open as an approval prompt (#207). A time, never the text.
      t.lastOutputAt = new Date().toISOString();
      send(t, 'output', { data });
    });
    pty.onExit(({ exitCode }) => {
      // node-pty 1.1's DLL backend leaves its conout listener running after
      // the pipe closes. Output has drained by onExit, so release it here.
      pty._agent?._conoutSocketWorker?.dispose();
      t.finished = true;
      t.exitCode = exitCode ?? null;
      t.pty = null;
      // The process is gone: say so to whatever tracks its sessions, before
      // anyone waiting on the exit asks whether they are still running (#205).
      try { t.ended?.(); } catch { /* the exit is still reported below */ }
      t.markExited();
      send(t, 'state', view(t));
      forgetFinished();
    });
    return view(t);
  } finally {
    reserved.delete(key);
    releaseTool();
  }
}

export function bindTerminalSession(launchId, sessionId, switchSession = false) {
  const terminal = [...terminals.values()].find((t) => t.launchId === launchId && !t.finished);
  if (!terminal) return;
  const first = !terminal.activitySeen;
  terminal.activitySeen = true;
  const changed = terminal.sessionId !== sessionId && (switchSession || !terminal.sessionId);
  if (changed) {
    // A name belongs to a chat (#221). Another chat in this terminal (/clear,
    // /resume) starts with none of the last one's: not its name, pin or title.
    if (terminal.sessionId) {
      terminal.name = null;
      terminal.pendingName = null;
      terminal.providerSource = null;
    }
    terminal.sessionId = sessionId;
  }
  if (!first && !changed) return;
  send(terminal, 'state', view(terminal));
  if (changed && terminal.pendingName) savePending(terminal);
}

/** Saves a name typed before the chat had an id. It stays on the terminal, to be tried again, if it cannot be saved. */
function savePending(t) {
  const title = t.pendingName;
  setManualName(t.tool, t.sessionId, title).then(() => {
    if (t.pendingName === title) t.pendingName = null;
  }).catch(() => {});
}

/**
 * Sets the resolved name a terminal shows, and tells its stream when it
 * changed. `sessionId` is the chat the name was worked out for: if the terminal
 * has moved to another chat since (a /clear during the reads), it is not set.
 */
export function setTerminalName(id, sessionId, name) {
  const t = terminals.get(id);
  if (!t || t.sessionId !== sessionId || JSON.stringify(t.name) === JSON.stringify(name)) return;
  t.name = name;
  send(t, 'state', view(t));
}

/** What a Codex thread offers as a name, for the terminals showing that chat. */
export function setProviderSource(tool, sessionId, source) {
  for (const t of terminals.values()) if (t.tool === tool && t.sessionId === sessionId) t.providerSource = source;
}

/** What naming a terminal needs that the page does not: neither is part of view(). */
export function terminalNameInputs(id) {
  const t = terminals.get(id);
  return { pending: t?.pendingName || null, providerSource: t?.providerSource || null };
}

function stop(t) {
  if (t.finished || t.closing) return;
  t.closing = true;
  try {
    t.pty.kill();
  } catch {
    t.closing = false;
    throw problem('The terminal could not be closed.', 500, 'EPTYKILL');
  }
}

/** A running or recently finished terminal, as the list shows it, or null. */
export function findTerminal(id) {
  const t = terminals.get(id);
  return t ? view(t) : null;
}

/**
 * Ends a terminal's process and waits for the exit. False when it had not
 * exited within `ms`: the caller must then treat the session as still running.
 */
export async function endTerminal(id, ms) {
  const t = terminals.get(id);
  if (!t) return true;
  stop(t);
  let timer;
  const exited = await Promise.race([
    t.exited.then(() => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
  ]);
  clearTimeout(timer);
  return exited;
}

export function closeTerminals() {
  shuttingDown = true;
  for (const t of terminals.values()) {
    try { stop(t); } catch { /* finish closing the other terminals */ }
  }
}

export function registerTerminalRoutes(app, start, { states = async () => ({}), stateRules = [], nameTerminals = async () => {} } = {}) {
  const lookup = (req, res, next) => {
    const terminal = terminals.get(req.params.id);
    if (!terminal) return res.status(404).json({ message: 'This terminal has closed.', code: 'ENOTERMINAL' });
    req.terminal = terminal;
    next();
  };
  const route = (fn) => async (req, res) => {
    try { await fn(req, res); } catch (err) {
      res.status(err.status || 500).json({ message: err.message, code: err.code || null });
    }
  };
  const active = (t, controller) => {
    if (t.finished || t.closing) throw problem('This terminal has closed.', 409, 'ETERMINALCLOSED');
    if (!t.controller || t.controller.id !== controller) throw problem('Connect to this terminal before sending input.', 409, 'ECTRL');
  };
  // The list carries each running terminal's state (#207); the rules that
  // produce it are served beside it, so the page can show them.
  // A state that cannot be worked out costs only that state, never the list.
  // Names are brought up to date here too, so a title the provider changes
  // (/rename in Claude Code) reaches the tabs (#223).
  app.get('/api/terminals', async (_req, res) => {
    // An exited terminal is named once; after that only a rename changes it, which names it directly.
    await nameTerminals(listTerminals().filter((t) => t.running || !t.name)).catch(() => {});
    const list = listTerminals();
    const found = await states(list).catch(() => ({}));
    res.json(list.map((t) => ({ ...t, activity: found[t.id] || null })));
  });
  app.get('/api/terminal-states', (_req, res) => res.json(stateRules));
  app.post('/api/terminals/:id/keep', lookup, route((req, res) => {
    if (typeof req.body?.keep !== 'boolean') throw problem('Say whether to keep this session.', 400, 'EBADKEEP');
    req.terminal.keep = req.body.keep;
    send(req.terminal, 'state', view(req.terminal));
    res.json(view(req.terminal));
  }));
  app.post('/api/terminals', route(async (req, res) => {
    const started = await start(req.body);
    // A launch in another window is not a terminal here and has no name to fill in.
    if (!started.id) return res.json(started);
    await nameTerminals([started]).catch(() => {});
    return res.json(findTerminal(started.id) || started);
  }));
  app.get('/api/terminals/:id/stream', lookup, (req, res) => {
    const t = req.terminal;
    t.controller?.replace();
    const controller = {
      id: randomUUID(),
      replace: () => { listener('replaced', {}); res.end(); },
    };
    t.controller = controller;
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    const listener = (event, data) => {
      if (res.writableLength > 2 * MAX_OUTPUT) return res.end();
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const heartbeat = setInterval(() => {
      if (res.writableLength > 2 * MAX_OUTPUT) res.end();
      else res.write(': keepalive\n\n');
    }, 15000);
    res.once('close', () => {
      clearInterval(heartbeat);
      t.listeners.delete(listener);
      if (t.controller === controller) t.controller = null;
      if (!res.writableEnded) res.end();
    });
    listener('ready', { controller: controller.id, first: !t.attached, data: t.output });
    t.attached = true;
    listener('state', view(t));
    t.listeners.add(listener);
  });
  app.post('/api/terminals/:id/input', lookup, route((req, res) => {
    const { data, controller } = req.body || {};
    if (typeof data !== 'string' || data.length > 32768) throw problem('Invalid terminal input.', 400, 'EBADINPUT');
    active(req.terminal, controller);
    req.terminal.pty.write(data);
    res.status(204).end();
  }));
  app.post('/api/terminals/:id/resize', lookup, route((req, res) => {
    const { cols, rows, controller } = req.body || {};
    if (!Number.isInteger(cols) || cols < 2 || cols > 500 || !Number.isInteger(rows) || rows < 2 || rows > 250) {
      throw problem('Invalid terminal size.', 400, 'EBADSIZE');
    }
    active(req.terminal, controller);
    req.terminal.pty.resize(cols, rows);
    res.status(204).end();
  }));
  app.post('/api/terminals/:id/rename', lookup, route(async (req, res) => {
    const { title } = req.body || {};
    if (!isValidManual(title)) throw problem('Use a task name from 1 to 80 characters.', 400, 'EBADTITLE');
    const t = req.terminal;
    // Saved first: a name that could not be saved is not shown as if it were.
    if (t.sessionId) await setManualName(t.tool, t.sessionId, title);
    else t.pendingName = title.trim();
    await nameTerminals([view(t)]);
    return res.json(view(t));
  }));
  app.post('/api/terminals/:id/close', lookup, route((req, res) => {
    stop(req.terminal);
    res.status(204).end();
  }));
}
