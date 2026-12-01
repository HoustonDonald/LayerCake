/** Optional installed-CLI self-updaters. No shell, downloads or provider calls in LayerCake itself. */
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readPrefs } from './appdata.js';
import { resolveAgentCommand } from './summaries.js';
import { listTerminals } from './terminal.js';
import { listLaunches } from './ingest.js';
import { beginToolUpdate } from './tool-use.js';

const TOOLS = ['claude', 'codex'];
const PREF = { claude: 'autoUpdateClaude', codex: 'autoUpdateCodex' };
const INTERVAL = 6 * 60 * 60 * 1000;
const TIMEOUT = 5 * 60 * 1000;
const LIMIT = 64 * 1024;
const label = (tool) => tool === 'claude' ? 'Claude Code' : 'Codex';
const plain = (value) => String(value || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').trim();

async function killTree(child) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    await new Promise((resolve, reject) => execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 10000, maxBuffer: 4096 }, (error) => error ? reject(error) : resolve()));
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

export function runUpdateCommand(program, args, { cwd, timeout = TIMEOUT } = {}) {
  return new Promise((resolve, reject) => {
    const [exe, ...prefix] = program;
    const child = spawn(exe, [...prefix, ...args], { cwd, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let failure;
    let stopping = false;
    const stop = async (message) => {
      if (stopping) return;
      stopping = true;
      failure = new Error(message);
      try { await killTree(child); } catch {
        child.kill();
        reject(new Error(`${message} Windows could not confirm termination of the updater process tree.`));
      }
    };
    const timer = setTimeout(() => { void stop('Update command timed out. Check the CLI installation before retrying.'); }, timeout);
    const receive = (chunk) => {
      const text = chunk.toString();
      const tooLarge = output.length + text.length > LIMIT;
      output += text.slice(0, LIMIT - output.length);
      if (tooLarge) void stop('Update command produced too much output. Check the CLI installation before retrying.');
    };
    child.stdout.on('data', receive);
    child.stderr.on('data', receive);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (failure) reject(Object.assign(failure, { details: plain(output).slice(-8000) }));
      else if (code !== 0) reject(Object.assign(new Error(`Update command exited with code ${code}.`), { details: plain(output).slice(-8000) }));
      else resolve(plain(output));
    });
  });
}

export function createToolUpdates({ readPreferences = readPrefs, resolveCommand = resolveAgentCommand, terminals = listTerminals,
  launches = listLaunches, now = Date.now, interval = INTERVAL, poll = 30000, runCommand = runUpdateCommand } = {}) {
  const states = Object.fromEntries(TOOLS.map((tool) => [tool, { enabled: false, status: 'idle', checkedAt: null, versionBefore: null,
    versionAfter: null, message: 'No update check yet.', details: '' }]));
  const due = { claude: 0, codex: 0 };
  const manual = new Set();
  const jobs = new Map();
  let timer;
  let stopped = false;
  let syncing;
  const snapshot = () => Object.fromEntries(TOOLS.map((tool) => [tool, { ...states[tool] }]));
  const inUse = (tool) => terminals().some((t) => t.running && t.tool === tool) || launches().some((launch) => {
    if ((launch.provider || 'claude') !== tool) return false;
    const fresh = now() - Date.parse(launch.createdAt) < 45000;
    // Claude prepopulates its launch's session before any report arrives.
    // Ended sessions release the grace; stale unreported external sessions
    // are not detectable once this initial grace expires.
    return launch.sessions?.length
      ? launch.sessions.some((session) => !session.ended && (session.lastSeenAt ? now() - Date.parse(session.lastSeenAt) < 45000 : fresh))
      : fresh;
  });

  function begin(tool) {
    if (stopped || jobs.has(tool)) return;
    const state = states[tool];
    const release = inUse(tool) ? null : beginToolUpdate(tool);
    if (!release) {
      state.status = 'deferred';
      state.message = `Waiting for ${label(tool)} sessions or operations in LayerCake to finish.`;
      return;
    }
    state.status = 'running';
    state.message = 'Checking and applying available updates…';
    state.details = '';
    state.versionBefore = null;
    state.versionAfter = null;
    const job = (async () => {
      let cwd;
      try {
        const command = await resolveCommand(tool);
        if (!command) {
          state.status = 'unsupported';
          state.message = `${label(tool)} was not found on PATH. Install it separately, then restart LayerCake.`;
          return;
        }
        cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'layercake-tool-update-'));
        state.versionBefore = await runCommand(command, ['--version'], { cwd, timeout: 15000 });
        const help = await runCommand(command, ['--help'], { cwd, timeout: 15000 });
        if (!/^\s*update(?:\s|,|\|)/m.test(help)) {
          state.status = 'unsupported';
          state.message = `This ${label(tool)} installation has no supported update command. Update it with its installation manager.`;
          state.versionAfter = state.versionBefore;
          return;
        }
        state.details = (await runCommand(command, ['update'], { cwd })).slice(-8000);
        const after = await resolveCommand(tool);
        if (!after) throw new Error('The CLI was not found after the updater finished. Check the installation before retrying.');
        state.versionAfter = await runCommand(after, ['--version'], { cwd, timeout: 15000 });
        state.status = 'completed';
        state.message = state.versionBefore === state.versionAfter
          ? 'Update command completed; installed version is unchanged. See its output for package-manager instructions.'
          : `Installed version changed from ${state.versionBefore} to ${state.versionAfter}.`;
        if (state.versionBefore === state.versionAfter && /(?:winget|homebrew|brew\s+upgrade|package.manager|update manually)/i.test(state.details)) {
          state.status = 'unsupported';
          state.message = 'The updater requires its installation manager. See its output for update instructions.';
        }
      } catch (error) {
        state.status = 'error';
        state.message = error.message;
        if (error.details) state.details = error.details;
      } finally {
        state.checkedAt = new Date(now()).toISOString();
        due[tool] = now() + interval;
        manual.delete(tool);
        release();
        if (cwd) await fs.rm(cwd, { recursive: true, force: true }).catch(() => {});
        jobs.delete(tool);
      }
    })();
    jobs.set(tool, job);
  }

  async function sync() {
    // Preference reads can overlap HTTP/timer triggers, so retain their ordering.
    if (syncing) { await syncing; return snapshot(); }
    syncing = (async () => {
      const prefs = await readPreferences();
      for (const tool of TOOLS) {
        const enabled = prefs[PREF[tool]] === true;
        if (enabled && !states[tool].enabled) due[tool] = 0;
        states[tool].enabled = enabled;
        if (!enabled && !manual.has(tool) && states[tool].status === 'deferred') {
          states[tool].status = 'idle';
          states[tool].message = 'Automatic updates are off.';
        }
      }
      for (const tool of TOOLS) if (manual.has(tool) || (states[tool].enabled && now() >= due[tool])) begin(tool);
    })();
    try { await syncing; } finally { syncing = null; }
    return snapshot();
  }

  return {
    snapshot,
    async status() {
      // A status read refreshes the flags, never starts a CLI or an update.
      const prefs = await readPreferences();
      return Object.fromEntries(TOOLS.map((tool) => [tool, { ...states[tool], enabled: prefs[PREF[tool]] === true }]));
    },
    sync,
    async request(tool) {
      if (!TOOLS.includes(tool)) throw Object.assign(new Error('Choose Claude Code or Codex.'), { status: 400, code: 'EBADTOOL' });
      if (stopped) throw Object.assign(new Error('LayerCake is closing.'), { status: 503, code: 'ECLOSING' });
      manual.add(tool);
      await sync();
      return snapshot();
    },
    start() {
      if (timer || stopped) return;
      void sync().catch(() => {});
      timer = setInterval(() => { void sync().catch(() => {}); }, poll);
      timer.unref?.();
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      if (syncing) await syncing.catch(() => {});
      await Promise.allSettled([...jobs.values()]);
    },
  };
}
