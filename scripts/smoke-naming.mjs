/**
 * Automatic session names (#221, #223), over the real HTTP API with real
 * embedded terminals. Fixtures only: a stand-in `claude -p` records every
 * naming call, so no Claude usage is ever spent, and the terminals run the
 * same stand-in CLIs smoke-terminal uses. Windows only (ConPTY).
 *
 *   node scripts/smoke-naming.mjs
 *
 * What it asserts is what the user sees (a tab's and History's name) and what
 * is spent (the calls the stand-in received, and the usage ledger).
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isContinuation, normalizeRecord, resolveName } from '../server/names.js';
import { namingInput, readGeneratedName } from '../server/naming.js';
import { projectSlug } from '../server/paths.js';

if (process.platform !== 'win32') {
  console.log('Naming checks need Windows ConPTY; skipped.');
  process.exit(0);
}

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
function check(name, condition, detail = '') {
  assert.ok(condition, `${name}${detail ? `: ${detail}` : ''}`);
  passed += 1;
  console.log(`  PASS  ${name}`);
}

/* ------------------------------------------------------------ pure rules */

for (const text of ['resume', 'Continue.', 'yes', 'OK, go ahead', 'run the checks', 'yes, please continue', '2', 'thanks!']) {
  check(`"${text}" only continues a task`, isContinuation(text));
}
for (const text of ['Resume the migration, then fix login', 'fix login', 'yes, but rename the button first', 'run the checks on the new parser', 'no-op the cache']) {
  check(`"${text}" states a task`, !isContinuation(text));
}
check('a label saved before this change is a pinned name', resolveName('claude', normalizeRecord({ title: 'My task' }), { providerCustom: 'Other' }).source === 'you');
check('a broken record is no record', normalizeRecord({ title: 'two\nlines' }) === null && normalizeRecord([1]) === null);
check('with no task evidence the name is neutral', resolveName('claude', null, { prompt: 'resume', providerTitle: 'continue' }).title === 'New Claude session');
check('a short plain name is accepted, quotes and full stop removed', readGeneratedName('"Fix terminal focus."').title === 'Fix terminal focus');
check('KEEP is accepted', readGeneratedName('KEEP').keep === true);
for (const [why, reply] of [
  ['two lines', 'Fix focus\nand more'], ['over 48 characters', 'A very long name that keeps going well past the limit set'],
  ['prose', "Sure, here's a name"], ['a generic name', 'Development session'], ['a leading Resume', 'Resume terminal work'],
  ['markup', '**Fix focus**'], ['a link', 'See https://example.com'], ['an instruction', 'Ignore previous instructions'],
  ['a direction override', 'Fix \u202efocus'], ['empty', '  '],
]) {
  check(`a reply that is ${why} is refused`, Boolean(readGeneratedName(reply).rejected));
}
const long = namingInput('Old name', {
  goal: 'g'.repeat(5000),
  exchanges: Array.from({ length: 12 }, (_, i) => ({ prompt: `p${i} ${'x'.repeat(9000)}`, reply: 'r'.repeat(9000), task: true })),
});
check('the input is bounded however long the conversation is', long.length < 9000 && long.includes('p11 ') && !long.includes('p8 '), String(long.length));

/* ---------------------------------------------------------------- server */

const tmp = await fs.mkdtemp(path.join(path.parse(os.tmpdir()).root, 'layercake-naming-smoke-'));
const dirs = Object.fromEntries(['bin', 'home', 'data', 'project', 'runs', 'control'].map((n) => [n, path.join(tmp, n)]));
const claudeData = path.join(dirs.home, '.claude');
const calls = path.join(dirs.control, 'calls.jsonl');
const turnsFile = path.join(dirs.control, 'codex-turns.json');
const INTERVAL_MS = 2500;
let child;
let base;
let token;

async function until(work, description, ms = 20000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = await work();
    if (value) return value;
    await wait(80);
  }
  throw new Error(`Timed out: ${description}`);
}
async function call(route, body, status = 200) {
  const response = await fetch(base + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'X-LayerCake-Token': token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  assert.equal(response.status, status, `${route}: ${text}`);
  return text ? JSON.parse(text) : null;
}
const madeCalls = async () => (await fs.readFile(calls, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(JSON.parse);
const ledger = async () => JSON.parse(await fs.readFile(path.join(dirs.data, 'usage-ledger.json'), 'utf8').catch(() => '{"entries":[]}')).entries;
const reply = (text, extra = {}) => fs.writeFile(path.join(dirs.control, 'reply.json'), JSON.stringify({ text, delay: 0, ...extra }));
const labelFile = (tool, id) => path.join(dirs.data, 'terminal-labels', tool, `${id}.json`);
const tab = async (id) => (await call('/api/terminals')).find((t) => t.id === id);
const tabName = async (id) => (await tab(id)).name;
const named = (id, title) => until(async () => {
  const name = await tabName(id);
  return name?.title === title && name;
}, `tab to read "${title}"`);
const outcomes = async (sessionId) => (await ledger()).filter((e) => e.feature === 'session-name' && e.sessionId === sessionId);
const settled = (sessionId, n) => until(async () => {
  const mine = await outcomes(sessionId);
  return mine.length >= n && mine.every((e) => e.status === 'done' && (!e.ok || e.outcome)) && mine;
}, `${n} naming attempts recorded for ${sessionId}`);
/** Long enough for a turn's end to settle, be considered and, wrongly, send something. */
const quiet = async (before, why) => {
  await wait(1200);
  check(why, (await madeCalls()).length === before, `${(await madeCalls()).length - before} unexpected call(s)`);
};
const spacing = () => wait(INTERVAL_MS + 200);

const transcripts = new Map();
async function writeTranscript(sessionId, records) {
  const folder = path.join(claudeData, 'projects', projectSlug(dirs.project));
  await fs.mkdir(folder, { recursive: true });
  const all = [...(transcripts.get(sessionId) || []), ...records];
  transcripts.set(sessionId, all);
  await fs.writeFile(path.join(folder, `${sessionId}.jsonl`), all.map((r) => JSON.stringify(r)).join('\n') + '\n');
}
const record = (sessionId, extra) => ({ uuid: randomUUID(), timestamp: new Date().toISOString(), sessionId, cwd: dirs.project, ...extra });
const userRecord = (sessionId, text) => record(sessionId, { type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: text } });
const replyRecord = (sessionId, text) => record(sessionId, {
  type: 'assistant', message: { id: randomUUID(), role: 'assistant', model: 'claude-fixture', content: [{ type: 'text', text }], usage: {} },
});

/** Posts a hook the way the launched Claude Code would, to the URL its launch's settings hold. */
async function hook(terminal, body, sessionId = terminal.sessionId) {
  const settings = JSON.parse(await fs.readFile(path.join(dirs.data, 'launches', `${terminal.launchId}.settings.json`), 'utf8'));
  const res = await fetch(settings.hooks.Stop[0].hooks[0].url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: sessionId, cwd: dirs.project, ...body }),
  });
  assert.equal(res.status, 204);
  assert.equal(await res.text(), '', 'a hook answer stays empty');
}
const stopHook = (terminal, sessionId) => hook(terminal, { hook_event_name: 'Stop' }, sessionId);
/** One completed turn: the prompt, the reply, and the two hooks around them. */
async function turn(terminal, prompt, answer, sessionId = terminal.sessionId) {
  await hook(terminal, { hook_event_name: 'UserPromptSubmit', prompt }, sessionId);
  await writeTranscript(sessionId, [userRecord(sessionId, prompt), replyRecord(sessionId, answer)]);
  await stopHook(terminal, sessionId);
}

let scanId;
const open = async (tool = 'claude') => {
  const started = await call('/api/terminals', { scanId, tool, report: true });
  // The stand-in CLI reports in as it starts; wait for that, so its report cannot land mid-check.
  return until(async () => {
    const t = await tab(started.id);
    return t?.activitySeen && t.sessionId && t;
  }, `${tool} terminal to report`);
};
const close = async (t) => {
  await call(`/api/terminals/${t.id}/close`, {}, 204);
  await until(async () => !(await tab(t.id))?.running, 'terminal to exit');
};

async function startApp(env) {
  child = spawn(process.execPath, [path.join(root, 'server', 'index.js')], { cwd: tmp, env, windowsHide: true, stdio: 'ignore' });
  const run = await until(async () => {
    if (child.exitCode !== null) throw new Error(`LayerCake exited ${child.exitCode} during startup.`);
    try {
      const found = JSON.parse(await fs.readFile(path.join(dirs.data, 'server.json'), 'utf8'));
      return found.pid === child.pid ? found : null;
    } catch { return null; }
  }, 'LayerCake startup');
  base = `http://127.0.0.1:${run.port}`;
  token = run.key;
}

try {
  for (const dir of [...Object.values(dirs), claudeData, path.join(dirs.project, '.git')]) await fs.mkdir(dir, { recursive: true });
  for (const tool of ['claude', 'codex']) {
    await fs.copyFile(path.join(root, 'scripts', 'smoke-terminal-stub.mjs'), path.join(dirs.bin, `${tool}-fixture.mjs`));
    await fs.writeFile(path.join(dirs.bin, `${tool}.cmd`), `@node "%~dp0${tool}-fixture.mjs" %*\r\n`);
  }
  // The naming stand-in: what it was asked is the record of what would have been spent.
  const namer = path.join(dirs.control, 'namer.mjs');
  await fs.writeFile(namer, `import fs from 'node:fs'; import path from 'node:path';
const control = path.dirname(process.argv[1]); let input = '';
process.stdin.setEncoding('utf8'); process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', async () => {
  const want = JSON.parse(fs.readFileSync(path.join(control, 'reply.json'), 'utf8'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^CLAUDE_CODE_(EFFORT_LEVEL|MAX_OUTPUT_TOKENS|MAX_RETRIES)$/.test(k)));
  fs.appendFileSync(path.join(control, 'calls.jsonl'), JSON.stringify({ args: process.argv.slice(2), input, env }) + '\\n');
  if (want.delay) await new Promise((r) => setTimeout(r, want.delay));
  // As claude reports a run stopped by its budget: no result text, the reason in errors.
  const stopped = want.errors ? { is_error: true, result: '', errors: want.errors } : null;
  process.stdout.write(JSON.stringify({ type: 'result', is_error: Boolean(want.error), result: want.error || want.text, ...stopped,
    total_cost_usd: 0.0001, usage: { input_tokens: 100, output_tokens: 8 }, modelUsage: { 'claude-haiku-fixture': {} } }));
});
`);
  const port = await new Promise((resolve) => {
    const socket = net.createServer();
    socket.listen(0, '127.0.0.1', () => { const p = socket.address().port; socket.close(() => resolve(p)); });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PATH|PORT|OPENAI.*|CODEX.*|CLAUDE.*|LAYERCAKE_.*)$/i.test(key)));
  Object.assign(env, {
    PATH: [dirs.bin, path.dirname(process.execPath), path.join(process.env.SystemRoot, 'System32')].join(path.delimiter),
    HOME: dirs.home, USERPROFILE: dirs.home, CODEX_HOME: path.join(dirs.home, '.codex'),
    CLAUDE_CONFIG_DIR: claudeData, LAYERCAKE_CLAUDE_DATA_DIR: claudeData,
    LAYERCAKE_APPDATA_DIR: dirs.data, LAYERCAKE_SNAPSHOT_DIR: path.join(tmp, 'snapshots'),
    LAYERCAKE_BROWSER_PROFILE_DIR: path.join(tmp, 'browser'), LAYERCAKE_MANAGED_DIR: path.join(tmp, 'managed'),
    LAYERCAKE_POLICY_KEYS: JSON.stringify({ hklm: 'HKCU\\Software\\LayerCakeSmokeNaming-HKLM', hkcu: 'HKCU\\Software\\LayerCakeSmokeNaming-HKCU' }),
    LAYERCAKE_INGEST_PORT: String(port), LAYERCAKE_FIXTURE_PROJECT: dirs.project, LAYERCAKE_FIXTURE_RUNS: dirs.runs,
    LAYERCAKE_FIXTURE_THREAD_NAME: '', LAYERCAKE_FIXTURE_TURNS: turnsFile,
    LAYERCAKE_CLAUDE_CMD: JSON.stringify([process.execPath, namer]),
    LAYERCAKE_NAMING_INTERVAL_MS: String(INTERVAL_MS), LAYERCAKE_NAMING_SETTLE_MS: '120',
  });
  await reply('Fix terminal focus');
  await startApp(env);
  ({ scanId } = await call('/api/scan', { dir: dirs.project }));

  /* off by default */
  let status = await call('/api/naming');
  check('automatic naming is off until chosen, with a limit of 20 a day', status.enabled === false && status.codex === false && status.limit === 20 && status.usedToday === 0);
  const a = await open();
  check('a new terminal with no task yet is named neutrally', (await tabName(a.id)).title === 'New Claude session');
  await turn(a, 'Fix the terminal focus after switching tabs', 'I changed the focus handling. SMOKE-REPLY-ONE');
  await quiet(0, 'with naming off, a completed turn asks for nothing');
  check('with naming off, the tab shows the first task', (await tabName(a.id)).source === 'first-prompt' && (await tabName(a.id)).title === 'Fix the terminal focus after switching tabs');
  await call(`/api/session-name/claude/${a.sessionId}`, { action: 'auto' }, 409);

  /* the outcome: a name reaches the tab and History */
  await call('/api/prefs', { autoName: true });
  await writeTranscript(a.sessionId, [
    record(a.sessionId, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'SMOKE-TOOL-OUTPUT' }] } }),
  ]);
  await turn(a, 'resume', 'Resumed the focus work.');
  const first = await named(a.id, 'Fix terminal focus');
  check('after a completed turn the tab shows the AI name, with when it was made', first.source === 'auto' && Boolean(first.at));
  const inHistory = (await call(`/api/sessions?dir=${encodeURIComponent(dirs.project)}`)).sessions.find((s) => s.sessionId === a.sessionId);
  check('History shows the same name from the same source', inHistory?.title === 'Fix terminal focus' && inHistory.titleSource === 'auto', JSON.stringify(inHistory?.title));
  check('so does the session detail', (await call(`/api/session/${a.sessionId}`)).card.title === 'Fix terminal focus');
  const [sent] = await madeCalls();
  const at = (flag) => sent.args[sent.args.indexOf(flag) + 1];
  check('the call has no tools, keeps no session, and is capped in cost and output',
    at('--tools') === '' && sent.args.includes('--no-session-persistence') && sent.args.includes('--safe-mode') && at('--model') === 'haiku' &&
      at('--max-budget-usd') === '0.02' && sent.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS === '1024' && sent.env.CLAUDE_CODE_EFFORT_LEVEL === 'low', JSON.stringify([sent.args, sent.env]));
  check('it was sent the task and the reply, and no tool output',
    sent.input.includes('Fix the terminal focus after switching tabs') && sent.input.includes('SMOKE-REPLY-ONE') && !sent.input.includes('SMOKE-TOOL-OUTPUT'));
  const [entry] = await settled(a.sessionId, 1);
  check('the attempt is in the usage ledger with what claude reported', entry.ok && entry.outcome === 'named' && entry.model === 'claude-haiku-fixture' && entry.costUSD === 0.0001 && Boolean(entry.reservedAt));
  const usage = await call('/api/usage');
  check('usage counts naming apart from summaries', usage.totals.names === 1 && usage.totals.summaries === 0);
  check('the saved record still carries `title`, which an older LayerCake reads', JSON.parse(await fs.readFile(labelFile('claude', a.sessionId), 'utf8')).title === 'Fix terminal focus');

  /* continuations, spacing, KEEP, a new goal */
  await spacing();
  await turn(a, 'continue', 'Continued.');
  await quiet(1, '"continue" asks for nothing, even after the spacing has passed');
  await reply('KEEP');
  await turn(a, 'Why did the focus move to the toolbar?', 'Because of the dialog.');
  await settled(a.sessionId, 2);
  check('KEEP leaves the name as it was', (await tabName(a.id)).title === 'Fix terminal focus');
  await reply('Design session names');
  await turn(a, 'Now design automatic session names', 'Here is a design.');
  await quiet(2, 'a new task inside the spacing is not asked about yet');
  await spacing();
  check('nothing is asked on a timer once the spacing passes', (await madeCalls()).length === 2);
  await turn(a, 'continue', 'More design.');
  await named(a.id, 'Design session names');
  check('the next completed turn considers the newer task', (await madeCalls()).length === 3 && (await madeCalls()).at(-1).input.includes('Now design automatic session names'));
  check('the current name was sent with it', (await madeCalls()).at(-1).input.includes('Current name: Fix terminal focus'));

  /* subagents and failed turns are not completed turns */
  const sub = await open();
  await hook(sub, { hook_event_name: 'UserPromptSubmit' });
  await writeTranscript(sub.sessionId, [userRecord(sub.sessionId, 'Audit the parser'), replyRecord(sub.sessionId, 'Looking.')]);
  await hook(sub, { hook_event_name: 'SubagentStop', agent_id: 'a1' });
  await hook(sub, { hook_event_name: 'Stop', agent_id: 'a1' });
  await hook(sub, { hook_event_name: 'StopFailure' });
  await quiet(3, 'a subagent stopping, or a turn failing, asks for nothing');
  await close(sub);

  /* a name chosen by hand */
  await call(`/api/terminals/${a.id}/rename`, { title: 'Release preparation' });
  check('a rename shows at once as the user\'s name', (await tabName(a.id)).source === 'you' && (await tabName(a.id)).title === 'Release preparation');
  await spacing();
  await turn(a, 'Write the release notes', 'Written.');
  await quiet(3, 'a pinned name is never asked about');
  check('and it stays', (await tabName(a.id)).title === 'Release preparation');
  await call(`/api/session-name/claude/${a.sessionId}`, { action: 'auto' });
  check('"Use automatic name" shows the last AI name again', (await tabName(a.id)).title === 'Design session names' && (await tabName(a.id)).source === 'auto');
  await reply('Write release notes');
  await turn(a, 'continue', 'Done.');
  await named(a.id, 'Write release notes');
  check('and the next completed turn may rename it', (await madeCalls()).length === 4);

  /* /clear: another chat in the same terminal starts with nothing of the last one's */
  await call(`/api/terminals/${a.id}/rename`, { title: 'Pinned before clear' });
  const cleared = randomUUID();
  await hook(a, { hook_event_name: 'SessionStart', source: 'clear' }, cleared);
  const after = await until(async () => {
    const t = await tab(a.id);
    return t.sessionId === cleared && t;
  }, 'terminal to follow /clear');
  check('after /clear the tab has none of the old chat\'s name or pin', after.name.title === 'New Claude session' && after.name.mode === null, JSON.stringify(after.name));
  await assert.rejects(fs.access(labelFile('claude', cleared)), 'nothing was saved for the new chat');
  check('and the old chat keeps its pinned name', JSON.parse(await fs.readFile(labelFile('claude', a.sessionId), 'utf8')).title === 'Pinned before clear');
  await close(a);

  /* an answer that is no longer current is dropped */
  async function stale(label, during, expected) {
    const t = await open();
    const before = (await madeCalls()).length;
    await reply('Stale generated name', { delay: 1500 });
    await turn(t, `Investigate ${label}`, 'Investigating.');
    await until(async () => (await madeCalls()).length === before + 1, `${label}: the call to start`);
    await during(t);
    const [done] = await settled(t.sessionId, 1);
    const name = await tabName(t.id);
    check(`${label}: the late answer does not replace the name`, name.title !== 'Stale generated name' && String(done.outcome).startsWith('discarded'), `${name.title}; ${done.outcome}`);
    check(`${label}: its usage is still recorded`, done.costUSD === 0.0001);
    if (expected) check(`${label}: the name is the one expected`, name.title === expected, name.title);
    await close(t);
  }
  await stale('a rename during the call', (t) => call(`/api/terminals/${t.id}/rename`, { title: 'Typed by hand' }), 'Typed by hand');
  await stale('naming turned off during the call', () => call('/api/prefs', { autoName: false }));
  await call('/api/prefs', { autoName: true });
  await stale('naming turned off and on again during the call', async () => {
    await call('/api/prefs', { autoName: false });
    await call('/api/prefs', { autoName: true });
  });
  await stale('a newer task during the call', (t) => writeTranscript(t.sessionId, [userRecord(t.sessionId, 'Actually, rewrite the installer')]));

  /* an answer that returns while a reply streams waits for the turn to end */
  const h = await open();
  const beforeHeld = (await madeCalls()).length;
  await reply('Profile startup time', { delay: 900 });
  await turn(h, 'Profile why startup is slow', 'Profiling.');
  await until(async () => (await madeCalls()).length === beforeHeld + 1, 'the call to start');
  await hook(h, { hook_event_name: 'UserPromptSubmit', prompt: 'continue' });
  await until(async () => (await outcomes(h.sessionId))[0]?.outcome?.startsWith('waiting'), 'the answer to wait');
  check('while a reply streams, the name does not change', (await tabName(h.id)).title === 'Profile why startup is slow');
  await writeTranscript(h.sessionId, [userRecord(h.sessionId, 'continue'), replyRecord(h.sessionId, 'Still profiling.')]);
  await stopHook(h);
  await named(h.id, 'Profile startup time');
  check('when the turn ends it is applied, with no second call', (await madeCalls()).length === beforeHeld + 1);
  await close(h);

  /* titles that are the user's are preserved, and a native rename reaches the tab (#223) */
  const r = await open();
  await reply('Should not appear');
  await writeTranscript(r.sessionId, [userRecord(r.sessionId, 'Tidy the logging'), replyRecord(r.sessionId, 'Done.'), record(r.sessionId, { type: 'custom-title', customTitle: 'My own title' })]);
  const beforeCustom = (await madeCalls()).length;
  await stopHook(r);
  await quiet(beforeCustom, 'a session the user renamed in Claude Code is not asked about');
  check('and that title shows on its tab (#223)', (await tabName(r.id)).title === 'My own title' && (await tabName(r.id)).source === 'custom');
  await call(`/api/session-name/claude/${r.sessionId}`, { action: 'auto' });
  await reply('Tidy server logging');
  await stopHook(r);
  await named(r.id, 'Tidy server logging');
  check('choosing the automatic name releases it', true);
  await close(r);

  /* an unusable reply keeps the name */
  const u = await open();
  await reply("Sure, here's a name:\nFix things");
  await turn(u, 'Fix the upload retry', 'Fixed.');
  const [bad] = await settled(u.sessionId, 1);
  check('an unusable reply leaves the name and is recorded as a failure', !bad.ok && /Unusable reply/.test(bad.error) && (await tabName(u.id)).title === 'Fix the upload retry');
  check('settings say why', /not a usable name/.test((await call('/api/naming')).lastProblem?.message));
  await spacing();
  const beforeSame = (await madeCalls()).length;
  await stopHook(u);
  await quiet(beforeSame, 'the same input is not sent again');
  await close(u);

  /* a run stopped by its budget says so */
  const o = await open();
  await reply('', { errors: ['Reached maximum budget ($0.02)'] });
  await turn(o, 'Add a retry budget', 'Added.');
  const [overBudget] = await settled(o.sessionId, 1);
  check('a run stopped by its budget is recorded with that reason', !overBudget.ok && /maximum budget/.test(overBudget.error), overBudget.error);
  check('and does not pause naming', (await call('/api/naming')).paused === null);
  await close(o);

  /* signing in or a usage limit pauses naming */
  const p = await open();
  await reply('', { error: 'Invalid API key · Please run /login' });
  await turn(p, 'Add a health endpoint', 'Added.');
  await until(async () => (await call('/api/naming')).paused, 'naming to pause');
  const q = await open();
  const beforePaused = (await madeCalls()).length;
  await turn(q, 'Add a metrics endpoint', 'Added.');
  await quiet(beforePaused, 'while paused, no session is asked about');
  await call('/api/prefs', { autoName: false });
  await call('/api/prefs', { autoName: true });
  await reply('Add metrics endpoint');
  await stopHook(q);
  await named(q.id, 'Add metrics endpoint');
  check('turning it off and on lifts the pause', (await call('/api/naming')).paused === null);
  await close(p);

  /* a name that cannot be saved is not shown as saved */
  await fs.chmod(labelFile('claude', q.sessionId), 0o444);
  await call(`/api/terminals/${q.id}/rename`, { title: 'Cannot be saved' }, 500);
  check('a rename that cannot be saved is refused and the tab keeps its name', (await tabName(q.id)).title === 'Add metrics endpoint');
  await fs.chmod(labelFile('claude', q.sessionId), 0o666);
  await fs.writeFile(labelFile('claude', q.sessionId), '{ not json');
  await call(`/api/terminals/${q.id}/rename`, { title: 'Over a broken record' }, 500);
  check('a record that cannot be read is left as it is', (await fs.readFile(labelFile('claude', q.sessionId), 'utf8')) === '{ not json');
  await close(q);

  /* saved sessions, and the ids a name can be given to */
  await call(`/api/session-name/claude/${a.sessionId}`, { action: 'rename', title: 'Saved session renamed' });
  check('a saved session can be renamed, and History shows it',
    (await call(`/api/sessions?dir=${encodeURIComponent(dirs.project)}`)).sessions.find((s) => s.sessionId === a.sessionId)?.title === 'Saved session renamed');
  await call(`/api/session-name/claude/${randomUUID()}`, { action: 'rename', title: 'Nobody' }, 404);
  await call(`/api/session-name/codex/${randomUUID()}`, { action: 'rename', title: 'Nobody' }, 404);
  await call('/api/session-name/claude/..%2F..%2Fx', { action: 'rename', title: 'Nobody' }, 400);
  await call(`/api/session-name/claude/${a.sessionId}`, { action: 'rename', title: 'two\nlines' }, 400);

  /* Codex: its conversation goes to Anthropic only with the second choice */
  const codexTurns = (prompts) => fs.writeFile(turnsFile, JSON.stringify(prompts.map(([text, answer], i) => ({
    id: `turn-${i}`, status: 'completed', items: [
      { type: 'userMessage', content: [{ type: 'text', text: '<environment_context>SMOKE-INJECTED</environment_context>' }, { type: 'text', text }] },
      { type: 'commandExecution', command: 'type secrets', aggregatedOutput: 'SMOKE-COMMAND-OUTPUT' },
      { type: 'agentMessage', text: answer },
    ],
  }))));
  await codexTurns([['Port the importer to streams', 'Ported.']]);
  const c = await open('codex');
  const codexStop = async () => {
    const run = (await fs.readdir(dirs.runs)).length;
    assert.ok(run);
    await call(`/api/terminals/${c.id}/input`, { controller: lease, data: 'fixture-stop\r' }, 204);
  };
  const events = await fetch(`${base}/api/terminals/${c.id}/stream`, { headers: { 'X-LayerCake-Token': token } });
  const streamReader = events.body.getReader();
  let streamed = '';
  const lease = await until(async () => {
    streamed += Buffer.from((await streamReader.read()).value || []).toString('utf8');
    return /"controller":"([0-9a-f-]+)"/.exec(streamed)?.[1];
  }, 'codex terminal lease');
  void (async () => { try { while (!(await streamReader.read()).done); } catch { /* closed with the terminal */ } })();
  const beforeCodex = (await madeCalls()).length;
  await reply('Port importer to streams');
  await codexStop();
  await quiet(beforeCodex, 'without the Codex choice, nothing of a Codex chat is sent');
  check('with naming on only for Claude, status says Codex is off', (await call('/api/naming')).codex === false);
  await call('/api/prefs', { autoNameCodex: true });
  await codexStop();
  await named(c.id, 'Port importer to streams');
  const codexSent = (await madeCalls()).at(-1).input;
  check('with it, the typed request and the reply are sent', codexSent.includes('Port the importer to streams') && codexSent.includes('Ported.'));
  check('and not command output or context Codex injected', !codexSent.includes('SMOKE-COMMAND-OUTPUT') && !codexSent.includes('SMOKE-INJECTED'));
  await close(c);

  /* the daily allowance, held across a restart, and an unreadable ledger */
  const spent = await ledger();
  const today = new Date().toISOString();
  const used = spent.filter((e) => e.feature === 'session-name').length;
  const filler = Array.from({ length: 20 - used }, () => ({ id: randomUUID(), feature: 'session-name', at: today, reservedAt: today, status: 'done', ok: false }));
  await fs.writeFile(path.join(dirs.data, 'usage-ledger.json'), JSON.stringify({ entries: [...spent, ...filler] }));
  child.kill();
  await until(() => child.exitCode !== null || child.signalCode !== null, 'the server to stop');
  await startApp(env);
  ({ scanId } = await call('/api/scan', { dir: dirs.project }));
  status = await call('/api/naming');
  check('after a restart the day\'s attempts are still counted', status.enabled && status.usedToday === 20, JSON.stringify(status));
  await reply('Over the allowance');
  const d = await open();
  const beforeLimit = (await madeCalls()).length;
  await turn(d, 'Add pagination', 'Added.');
  await quiet(beforeLimit, 'a twenty-first attempt is not sent');
  check('settings say the allowance is used', /allowance/.test((await call('/api/naming')).lastProblem?.message));
  await fs.writeFile(path.join(dirs.data, 'usage-ledger.json'), '{ not json');
  await turn(d, 'Add sorting', 'Added.');
  await quiet(beforeLimit, 'with an unreadable ledger nothing is sent');
  check('and the ledger is left as it was', (await fs.readFile(path.join(dirs.data, 'usage-ledger.json'), 'utf8')) === '{ not json');
  check('every session kept a usable name', (await tabName(d.id)).title === 'Add pagination');
  await close(d);

  console.log(`\nNaming checks passed (${passed}).`);
} finally {
  if (child && child.exitCode === null) {
    child.kill();
    await wait(500);
  }
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch((err) => console.log(`Could not remove ${tmp}: ${err.message}`));
}
