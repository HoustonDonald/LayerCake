/** Multi-project API and process checks. --serve keeps this isolated fixture up for browser QA. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectKey, projectLabel, restoreProjects } from '../client/projects.js';
import { buildClientIfStale } from './build-if-stale.js';
import { projectSlug } from '../server/paths.js';
import { minimalTranscript } from './smoke-sessions.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const serve = process.argv.includes('--serve');
await buildClientIfStale();
const fixture = await fs.mkdtemp(path.join(path.parse(os.tmpdir()).root, 'layercake-projects-'));
const home = path.join(fixture, 'home');
const data = path.join(fixture, 'data');
const bin = path.join(fixture, 'bin');
const runs = path.join(fixture, 'runs');
const projects = [path.join(fixture, 'shop'), path.join(fixture, 'api'), path.join(fixture, 'worktree', 'shop')];
const savedSession = '12345678-1234-4234-8234-123456789abc';
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let child;
let base;
let token;
async function until(check, name) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) { const value = await check(); if (value) return value; await delay(100); }
  throw new Error(`Timed out: ${name}`);
}
async function call(route, body, expected = 200) {
  const response = await fetch(base + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'X-LayerCake-Token': token, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();
  assert.equal(response.status, expected, `${route}: ${text}`);
  return text ? JSON.parse(text) : null;
}
const runRecords = async () => (await Promise.all((await fs.readdir(runs)).map(async (name) => {
  try { return JSON.parse(await fs.readFile(path.join(runs, name), 'utf8')); } catch { return null; }
}))).filter(Boolean);
try {
  for (const dir of [home, bin, runs, path.join(home, '.claude'), ...projects.map((p) => path.join(p, '.git', 'refs', 'heads'))]) await fs.mkdir(dir, { recursive: true });
  for (const [index, dir] of projects.entries()) {
    await fs.writeFile(path.join(dir, 'CLAUDE.md'), `# ${path.basename(dir)}\nConfiguration marker ${index}.\n`);
    await fs.writeFile(path.join(dir, '.git', 'HEAD'), `ref: refs/heads/fixture-${index}\n`);
    await fs.writeFile(path.join(dir, '.git', 'refs', 'heads', `fixture-${index}`), 'a'.repeat(40) + '\n');
  }
  for (const tool of ['claude', 'codex']) {
    await fs.copyFile(path.join(root, 'scripts', 'smoke-terminal-stub.mjs'), path.join(bin, `${tool}-fixture.mjs`));
    await fs.writeFile(path.join(bin, `${tool}.cmd`), `@"${process.execPath}" "%~dp0${tool}-fixture.mjs" %*\r\n`);
  }
  const transcriptDir = path.join(home, '.claude', 'projects', projectSlug(projects[2]));
  await fs.mkdir(transcriptDir, { recursive: true });
  await minimalTranscript(transcriptDir, savedSession, projects[2], 'Finished fixture in another checkout');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:PATH|PORT|OPENAI.*|CODEX.*|CLAUDE.*|LAYERCAKE_.*)$/i.test(key)));
  Object.assign(env, {
    PATH: [bin, path.dirname(process.execPath), path.join(process.env.SystemRoot || '', 'System32')].join(path.delimiter),
    HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'), LAYERCAKE_CLAUDE_DATA_DIR: path.join(home, '.claude'),
    LAYERCAKE_APPDATA_DIR: data, LAYERCAKE_SNAPSHOT_DIR: path.join(fixture, 'snapshots'),
    LAYERCAKE_MANAGED_DIR: path.join(fixture, 'managed'), LAYERCAKE_INGEST_PORT: '0',
    LAYERCAKE_POLICY_KEYS: JSON.stringify({ hklm: 'HKCU\\Software\\LayerCakeSmokeProjects-HKLM', hkcu: 'HKCU\\Software\\LayerCakeSmokeProjects-HKCU' }),
    LAYERCAKE_FIXTURE_PROJECT: projects[1], LAYERCAKE_FIXTURE_RUNS: runs, LAYERCAKE_LAUNCH_DRY_RUN: '1',
  });
  child = spawn(process.execPath, [path.join(root, 'server', 'index.js')], { cwd: fixture, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (chunk) => { log += chunk; }); child.stderr.on('data', (chunk) => { log += chunk; });
  const record = await until(async () => {
    if (child.exitCode != null) throw new Error(`Server exited ${child.exitCode}: ${log}`);
    try { return JSON.parse(await fs.readFile(path.join(data, 'server.json'), 'utf8')); } catch { return null; }
  }, 'server startup');
  base = `http://127.0.0.1:${record.port}`; token = record.key;
  const a = await call('/api/scan', { dir: projects[0] });
  const b = await call('/api/scan', { dir: projects[1] });
  assert.equal((await fetch(`${base}/api/scan/${a.scanId}`)).status, 403);
  assert.equal((await call(`/api/scan/${a.scanId}`)).projectDir, projects[0]);
  assert.equal((await call(`/api/scan/${b.scanId}`)).projectDir, projects[1]);
  await call(`/api/file?scanId=${a.scanId}&path=${encodeURIComponent(path.join(projects[1], 'CLAUDE.md'))}`, undefined, 403);
  const outsideFile = path.join(projects[1], 'CLAUDE.md');
  const outsideBefore = await fs.readFile(outsideFile, 'utf8');
  await call('/api/write', {
    scanId: a.scanId, path: outsideFile, content: 'must not cross project boundary\n',
  }, 403);
  assert.equal(await fs.readFile(outsideFile, 'utf8'), outsideBefore);
  const aFile = await call(`/api/file?scanId=${a.scanId}&path=${encodeURIComponent(path.join(projects[0], 'CLAUDE.md'))}`);
  assert.match(aFile.content, /marker 0/);
  console.log('PASS: project scans enforce read/write boundaries and require authentication.');

  const saved = await call('/api/prefs', { activeProject: projects[1], openProjects: [
    { dir: projects[0], navigation: { mode: 'sessions', tool: 'claude', draft: 'must not persist', sessions: { scope: 'project', filter: 'claude', selected: { kind: 'session', id: 'fixture', injected: true } } } },
    { dir: projects[1], navigation: { mode: 'explorer', tool: 'codex' } },
    { dir: projects[0].toUpperCase() }, { dir: 'relative-project' }, { dir: 7 },
  ] });
  assert.equal(saved.openProjects.length, process.platform === 'win32' ? 2 : 3);
  assert.equal(saved.openProjects[0].navigation.sessions.filter, 'claude');
  assert.equal(saved.openProjects[0].navigation.draft, undefined);
  assert.equal(saved.openProjects[0].navigation.sessions.selected.injected, undefined);
  assert.equal(restoreProjects(saved).activeId, projectKey(projects[1]));
  assert.equal(restoreProjects({ lastDir: projects[0] }).projects[0].dir, projects[0]);
  assert.equal(restoreProjects({ lastDir: projects[0], openProjects: [] }).projects.length, 0);
  assert.notEqual(projectKey(projects[0]), projectKey(projects[2]));
  assert.equal(projectKey('/'), '/');
  assert.notEqual(projectKey('/Case'), projectKey('/case'));
  assert.equal(projectLabel(projects[0], projects.map((dir) => ({ dir }))), projects[0]);
  console.log('PASS: preferences round-trip independent project navigation, validate nested fields, migrate lastDir, and distinguish worktrees.');

  let launched = [];
  if (process.platform === 'win32') {
    launched = await Promise.all([
      call('/api/terminals', { scanId: a.scanId, tool: 'claude', report: true }),
      call('/api/terminals', { scanId: b.scanId, tool: 'codex', report: true }),
    ]);
    assert.equal(launched[0].cwd, projects[0]); assert.equal(launched[1].cwd, projects[1]);
    await until(async () => (await runRecords()).length === 2, 'fixture processes');
    const records = await runRecords();
    assert.ok(records.some((r) => r.tool === 'claude' && r.cwd === projects[0]));
    assert.ok(records.some((r) => r.tool === 'codex' && r.cwd === projects[1]));
    console.log('PASS: concurrent Claude and Codex processes actually start in different project folders.');
  }
  for (let i = 0; i < 9; i += 1) await call('/api/scan', { dir: projects[2] });
  assert.equal((await call(`/api/scan/${a.scanId}`, undefined, 404)).code, 'ESCANGONE');
  assert.equal((await call(`/api/scan/${b.scanId}`, undefined, 404)).code, 'ESCANGONE');
  const current = await call('/api/scan', { dir: projects[1] });
  assert.equal((await call(`/api/scan/${current.scanId}`)).projectDir, projects[1]);
  const live = await call('/api/terminals');
  for (const terminal of launched) assert.ok(live.some((t) => t.id === terminal.id && t.running));
  console.log('PASS: expired scans can be reacquired while terminals in both projects keep running.');

  await call('/api/prefs', { activeProject: projects[0], openProjects: projects.slice(0, 2).map((dir, index) => ({ dir,
    navigation: { mode: 'sessions', tool: 'claude', lastTerminal: launched[index]?.id || null, sessions: { filter: 'all', scope: 'project' } },
  })) });
  if (serve) {
    const info = { fixture, base, token, url: `${base}/#t=${token}`, projects, savedSession, terminals: launched, stop: path.join(fixture, 'stop') };
    await fs.mkdir(path.join(root, 'dist'), { recursive: true });
    await fs.writeFile(path.join(root, 'dist', 'project-fixture.json'), JSON.stringify(info, null, 2));
    console.log(`Browser fixture ready: ${base}. Details: dist/project-fixture.json`);
    while (!(await fs.stat(info.stop).catch(() => null))) await delay(500);
  }
} finally {
  if (base) {
    const terminals = await call('/api/terminals').catch(() => []);
    for (const terminal of terminals.filter((t) => t.running)) await call(`/api/terminals/${terminal.id}/close`, {}, 204).catch(() => {});
    await delay(500);
  }
  child?.kill();
  if (path.basename(fixture).startsWith('layercake-projects-')) await fs.rm(fixture, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
