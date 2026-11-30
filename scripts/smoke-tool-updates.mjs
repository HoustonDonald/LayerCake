/** Installed updater fixtures only: no real CLI, package manager or provider usage. */
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const fixture = await fs.mkdtemp(path.join(path.parse(os.tmpdir()).root, 'layercake-updates-'));
const home = path.join(fixture, 'home');
const data = path.join(fixture, 'data');
const bin = path.join(fixture, 'bin');
const project = path.join(fixture, 'project');
const serve = process.argv.includes('--serve');
const exe = process.argv.includes('--exe');
let appPid;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let child;
let base;
let token;
async function until(work, description) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) { const value = await work(); if (value) return value; await wait(60); }
  throw new Error(`Timed out: ${description}`);
}
async function call(route, body, status = 200) {
  const response = await fetch(base + route, { method: body === undefined ? 'GET' : 'POST',
    headers: { 'X-LayerCake-Token': token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  assert.equal(response.status, status, `${route}: ${text}`);
  return text ? JSON.parse(text) : null;
}
async function events() {
  try { return (await fs.readFile(path.join(fixture, 'events.jsonl'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse); }
  catch { return []; }
}
async function finished(tool, expected = 'completed') {
  return until(async () => { const s = (await call('/api/tool-updates'))[tool]; return s.status === expected && s; }, `${tool} ${expected}`);
}

try {
  for (const dir of [home, path.join(home, '.claude'), bin, data, project]) await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(project, 'CLAUDE.md'), '# Updater fixture\n');
  const stub = `import fs from 'node:fs/promises'; import path from 'node:path'; import readline from 'node:readline';
const tool=path.basename(process.argv[1]).split('-')[0]; const folder=process.env.LAYERCAKE_UPDATER_FIXTURE;
const args=process.argv.slice(2); const mode=await fs.readFile(path.join(folder,tool+'-mode'),'utf8').catch(()=> 'ok');
await fs.appendFile(path.join(folder,'events.jsonl'),JSON.stringify({tool,args,cwd:process.cwd(),pid:process.pid})+'\\n');
if(args[0]==='--version'){console.log(tool+' '+await fs.readFile(path.join(folder,tool+'-version'),'utf8').catch(()=> '1.0.0'));}
else if(args[0]==='--help'){console.log(mode==='unsupported'?'Commands:\\n  resume':'Commands:\\n  update  Check and apply updates');}
else if(args[0]==='update'){await new Promise(r=>setTimeout(r,300)); if(mode==='error'){console.error('Fixture network failure');process.exitCode=1;}else{await fs.writeFile(path.join(folder,tool+'-version'),'1.1.0');console.log('Fixture update complete');}}
else {console.log('Fixture session ready'); const input=readline.createInterface({input:process.stdin});input.on('line',line=>{if(line==='exit')process.exit(0);});setInterval(()=>{},1000);}
`;
  for (const tool of ['claude', 'codex']) {
    await fs.writeFile(path.join(bin, `${tool}-fixture.mjs`), stub);
    await fs.writeFile(path.join(bin, `${tool}.cmd`), `@"${process.execPath}" "%~dp0${tool}-fixture.mjs" %*\r\n`);
  }
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PATH|PORT|OPENAI.*|CODEX.*|CLAUDE.*|LAYERCAKE_.*)$/i.test(key)));
  Object.assign(env, { PATH: [bin, path.dirname(process.execPath), path.join(process.env.SystemRoot, 'System32')].join(path.delimiter),
    HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    LAYERCAKE_CLAUDE_DATA_DIR: path.join(home, '.claude'), LAYERCAKE_APPDATA_DIR: data,
    LAYERCAKE_SNAPSHOT_DIR: path.join(fixture, 'snapshots'), LAYERCAKE_MANAGED_DIR: path.join(fixture, 'managed'),
    LAYERCAKE_POLICY_KEYS: JSON.stringify({ hklm: 'HKCU\\Software\\LayerCakeSmokeUpdates-HKLM', hkcu: 'HKCU\\Software\\LayerCakeSmokeUpdates-HKCU' }),
    LAYERCAKE_INGEST_PORT: '0', LAYERCAKE_UPDATER_FIXTURE: fixture, LAYERCAKE_LAUNCH_DRY_RUN: '1' });
  let log = '';
  if (exe) {
    Object.assign(env, { LAYERCAKE_BROWSER_PROFILE_DIR: path.join(fixture, 'browser') });
    const quote = (value) => `'${value.replaceAll("'", "''")}'`;
    const { stdout } = await promisify(execFile)(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', `$p=Start-Process -FilePath ${quote(path.join(root, 'dist', 'LayerCake.exe'))} -WorkingDirectory ${quote(fixture)} -WindowStyle Hidden -PassThru; $p.Id`],
      { env, cwd: fixture, windowsHide: true });
    appPid = Number(stdout.trim());
  } else {
    child = spawn(process.execPath, [path.join(root, 'server', 'index.js')], { cwd: fixture, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    appPid = child.pid;
    child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
  }
  const record = await until(async () => {
    if (child && child.exitCode !== null) throw new Error(log);
    try { return JSON.parse(await fs.readFile(path.join(data, 'server.json'), 'utf8')); } catch { return null; }
  }, 'server start');
  base = `http://127.0.0.1:${record.port}`; token = record.key;
  if (serve) {
    await fs.mkdir(path.join(root, 'dist', 'update-feature'), { recursive: true });
    await fs.writeFile(path.join(root, 'dist', 'update-feature', 'fixture.json'), JSON.stringify({ fixture, home, data, bin, project,
      base, token, url: `${base}/#t=${token}`, pid: appPid, exe }, null, 2));
    console.log(`Updater fixture ready: ${base}. Details: dist/update-feature/fixture.json`);
    await until(async () => { await wait(250); return true; }, 'settle');
    while (true) {
      if (child ? child.exitCode !== null : (() => { try { process.kill(appPid, 0); return false; } catch { return true; } })()) break;
      try { await fs.access(path.join(fixture, 'stop')); break; } catch { await wait(500); }
    }
  } else {
  assert.equal((await fetch(base + '/api/tool-updates')).status, 403);
  const initial = await call('/api/tool-updates');
  assert.equal(initial.claude.enabled, false); assert.equal(initial.codex.enabled, false);
  await wait(150); assert.equal((await events()).length, 0, 'Disabled startup and status GET must not spawn tools');
  const scan = await call('/api/scan', { dir: project });
  await call('/api/tool-updates/unknown', {}, 400);
  await call('/api/prefs', { autoUpdateClaude: 'true', autoUpdateCodex: null });
  assert.equal((await call('/api/tool-updates')).claude.enabled, false);
  const first = await call('/api/tool-updates/claude', {}, 202);
  assert.equal(first.claude.status, 'running');
  const refused = await call('/api/terminals', { scanId: scan.scanId, tool: 'claude' }, 409);
  assert.equal(refused.code, 'ETOOLUPDATING', 'Same-provider launch must be refused while updating');
  await call('/api/tool-updates/claude', {}, 202);
  const state = await finished('claude');
  assert.match(state.versionBefore, /1\.0\.0/); assert.match(state.versionAfter, /1\.1\.0/);
  let recorded = await events();
  assert.equal(recorded.filter((e) => e.tool === 'claude' && e.args[0] === 'update').length, 1);
  assert.equal(recorded.some((e) => e.tool === 'codex'), false);
  assert.ok(recorded.every((e) => e.cwd !== project && path.basename(e.cwd).startsWith('layercake-tool-update-')));
  console.log('PASS: authenticated API, disabled defaults, validated preferences, provider routing, duplicate suppression, neutral update cwd and version verification.');

  await call('/api/prefs', { autoUpdateCodex: true });
  await finished('codex');
  assert.equal((await call('/api/prefs')).autoUpdateCodex, true);
  const codexUpdatesBeforeRestart = (await events()).filter((event) => event.tool === 'codex' && event.args[0] === 'update').length;
  child.kill();
  await new Promise((resolve) => child.once('close', resolve));
  child = spawn(process.execPath, [path.join(root, 'server', 'index.js')], { cwd: fixture, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  appPid = child.pid;
  log = '';
  child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
  const restartedRecord = await until(async () => {
    if (child.exitCode !== null) throw new Error(log);
    try {
      const savedRecord = JSON.parse(await fs.readFile(path.join(data, 'server.json'), 'utf8'));
      return savedRecord.pid === child.pid && savedRecord;
    } catch { return null; }
  }, 'server restart with persisted preferences');
  base = `http://127.0.0.1:${restartedRecord.port}`; token = restartedRecord.key;
  // No preference write or manual update request occurs in the restarted run.
  await finished('codex');
  assert.equal((await events()).filter((event) => event.tool === 'codex' && event.args[0] === 'update').length,
    codexUpdatesBeforeRestart + 1, 'Persisted opt-in must run the updater after the real server listens again');
  console.log('PASS: persisted Codex opt-in triggers automatically after a real source-server restart without another enabling or update request.');
  const beforePoll = (await events()).length;
  await wait(200); await call('/api/tool-updates');
  assert.equal((await events()).length, beforePoll, 'Status GET must not run a check');
  await call('/api/prefs', { autoUpdateCodex: false });
  await fs.writeFile(path.join(fixture, 'codex-mode'), 'unsupported');
  await call('/api/tool-updates/codex', {}, 202);
  await finished('codex', 'unsupported');
  await fs.writeFile(path.join(fixture, 'codex-mode'), 'error');
  await call('/api/tool-updates/codex', {}, 202);
  assert.match((await finished('codex', 'error')).details, /Fixture network failure/);
  console.log('PASS: enabling triggers updates, preferences persist, read-only status, unsupported CLI and updater failure are visible.');

  const restartedScan = await call('/api/scan', { dir: project });
  const terminal = await call('/api/terminals', { scanId: restartedScan.scanId, tool: 'claude' });
  await call('/api/tool-updates/claude', {}, 202);
  assert.equal((await call('/api/tool-updates')).claude.status, 'deferred');
  await call(`/api/terminals/${terminal.id}/close`, {}, 204);
  await until(async () => !(await call('/api/terminals')).find((t) => t.id === terminal.id)?.running, 'fixture terminal exit');
  // A manual retry after close does not need to wait for the scheduler poll.
  await call('/api/tool-updates/claude', {}, 202);
  await finished('claude');
  console.log('PASS: a running embedded fixture defers updates, and closing it permits the queued check.');

  // Direct manager checks use injected time/dependencies, not another scheduler service.
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    LAYERCAKE_APPDATA_DIR: data, LAYERCAKE_SNAPSHOT_DIR: path.join(fixture, 'snapshots') });
  const { createToolUpdates, runUpdateCommand } = await import('../server/tool-updates.js');
  const { acquireToolUse } = await import('../server/tool-use.js');
  let clock = 100000; let calls = 0; let enabled = true;
  const manager = createToolUpdates({ readPreferences: async () => ({ autoUpdateClaude: enabled }), now: () => clock,
    terminals: () => [], launches: () => [], interval: 100, resolveCommand: async () => [process.execPath],
    runCommand: async (_command, args) => { if (args[0] === 'update') { calls++; return 'done'; } return args[0] === '--help' ? '  update  Updates' : 'fixture 1'; } });
  const release = acquireToolUse('claude');
  await manager.sync(); assert.equal(manager.snapshot().claude.status, 'deferred'); assert.equal(calls, 0);
  enabled = false; await manager.sync(); release(); await manager.sync(); assert.equal(calls, 0);
  enabled = true; manager.start(); await until(() => manager.snapshot().claude.status === 'completed', 'enabled manager startup');
  assert.equal(calls, 1); await manager.sync(); assert.equal(calls, 1);
  clock += 101; await manager.sync(); await until(() => calls === 2, 'due scheduler'); await manager.stop();
  console.log('PASS: active CLI operation lease defers, disabling cancels automatic deferral, due time controls repeat checks.');

  const { registerLaunch, listLaunches, endLaunchSessions } = await import('../server/ingest.js');
  let launchClock = Date.now();
  let externalUpdates = 0;
  const freshLaunch = registerLaunch({ id: 'a225000000000001', secret: 'a'.repeat(48), dir: project,
    sessionId: 'a2250000-0000-4000-8000-000000000001', createdAt: new Date(launchClock).toISOString() });
  const freshView = listLaunches().find((launch) => launch.id === freshLaunch.id);
  assert.equal(freshView.sessions.length, 1, 'Claude launch prepopulates its session before any report');
  assert.equal(freshView.sessions[0].ended, false); assert.equal(freshView.sessions[0].lastSeenAt, null);
  const externalOptions = { readPreferences: async () => ({ autoUpdateClaude: true }), now: () => launchClock,
    terminals: () => [], launches: listLaunches, resolveCommand: async () => [process.execPath],
    runCommand: async (_command, args) => {
      if (args[0] === 'update') { externalUpdates++; return 'done'; }
      return args[0] === '--help' ? '  update  Updates' : 'fixture 1';
    } };
  const external = createToolUpdates(externalOptions);
  await external.sync();
  assert.equal(external.snapshot().claude.status, 'deferred', 'Fresh unreported Claude launch must defer the updater');
  assert.equal(externalUpdates, 0);
  launchClock += 45001;
  await external.sync(); await until(() => external.snapshot().claude.status === 'completed', 'external grace expiry');
  assert.equal(externalUpdates, 1, 'Named limit: a stale external launch with no reports is no longer detectable');
  await external.stop();
  const endedLaunch = registerLaunch({ id: 'a225000000000002', secret: 'b'.repeat(48), dir: project,
    sessionId: 'a2250000-0000-4000-8000-000000000002', createdAt: new Date(launchClock).toISOString() });
  endLaunchSessions(endedLaunch.id, 'fixture ended');
  await endedLaunch.persisting;
  const ended = createToolUpdates(externalOptions);
  await ended.sync(); await until(() => ended.snapshot().claude.status === 'completed', 'ended external launch');
  assert.equal(externalUpdates, 2, 'An ended session must not retain the fresh-launch grace');
  await ended.stop();
  console.log('PASS: actual Claude launch prepopulation defers until grace expiry, ended sessions do not defer, stale unreported external sessions remain a named detection limit.');

  let finishUpdate;
  let enteredUpdate;
  const entered = new Promise((resolve) => { enteredUpdate = resolve; });
  const gate = new Promise((resolve) => { finishUpdate = resolve; });
  const draining = createToolUpdates({ readPreferences: async () => ({ autoUpdateCodex: true }), terminals: () => [], launches: () => [],
    resolveCommand: async () => [process.execPath], runCommand: async (_command, args) => {
      if (args[0] === 'update') { enteredUpdate(); await gate; return 'done'; }
      return args[0] === '--help' ? '  update  Updates' : 'fixture 1';
    } });
  draining.start(); await entered;
  assert.throws(() => acquireToolUse('codex'), /updating/);
  let drained = false;
  const stopped = draining.stop().then(() => { drained = true; });
  await wait(30); assert.equal(drained, false); finishUpdate(); await stopped;
  assert.equal(draining.snapshot().codex.status, 'completed');
  console.log('PASS: enabled manager startup checks, new same-provider use is excluded, shutdown waits for the active updater.');

  const sleeper = path.join(fixture, 'sleeper.mjs');
  const pidFile = path.join(fixture, 'descendant.pid');
  await fs.writeFile(sleeper, `import {spawn} from 'node:child_process';import fs from 'node:fs';const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{windowsHide:true,stdio:'ignore'});fs.writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setInterval(()=>{},1000);`);
  await assert.rejects(runUpdateCommand([process.execPath, sleeper], [], { cwd: fixture, timeout: 1000 }), /timed out/);
  const descendant = Number(await fs.readFile(pidFile, 'utf8'));
  await until(() => { try { process.kill(descendant, 0); return false; } catch { return true; } }, 'timeout descendant cleanup');
  console.log('PASS: timeout terminates the updater process tree, including its child.');
  }
} finally {
  if (child && child.exitCode === null) { child.kill(); await new Promise((resolve) => child.once('close', resolve)); }
  if (exe && appPid) { try { process.kill(appPid); } catch { /* already closed through the app window */ } }
  if (path.basename(fixture).startsWith('layercake-updates-')) await fs.rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
