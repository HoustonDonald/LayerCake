/**
 * DOM workflow checks against `npm run smoke:projects -- --serve`.
 * Install the temporary test dependency with:
 *   npm install --prefix dist/ui-test-deps --no-save --ignore-scripts jsdom@26.1.0
 * No production dependencies are added. The PTY bridge is checked by the API
 * suite; here a small terminal view avoids pretending jsdom can render xterm.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const info = JSON.parse(await fs.readFile(path.join(root, 'dist', 'project-fixture.json'), 'utf8'));
const { JSDOM } = await import(pathToFileURL(path.join(root, 'dist', 'ui-test-deps', 'node_modules', 'jsdom', 'lib', 'api.js')));
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: info.url, pretendToBeVisual: true });
for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLTextAreaElement', 'Node', 'MutationObserver', 'CustomEvent']) globalThis[key] = dom.window[key];
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
globalThis.ResizeObserver = class { observe() {} disconnect() {} };
globalThis.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
globalThis.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
let confirm = false;
dom.window.confirm = () => confirm;
let heldLaunch;
let releaseLaunch;
const nativeFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const target = new URL(url, info.base);
  const response = await nativeFetch(target, options);
  if (heldLaunch && target.pathname === '/api/terminals' && options?.method === 'POST') {
    const gate = heldLaunch; heldLaunch = null; await gate;
  }
  return response;
};
const output = path.join(root, 'dist', 'project-ui-under-test.mjs');
await build({ entryPoints: [path.join(root, 'client', 'App.jsx')], outfile: output, bundle: true, platform: 'node', format: 'esm',
  external: ['react', 'react-dom', 'react-dom/client'], define: { 'process.env.NODE_ENV': '"development"' },
  plugins: [{ name: 'terminal-view-for-dom-checks', setup(builder) {
    builder.onLoad({ filter: /TerminalPane\.jsx$/ }, () => ({ loader: 'jsx', contents:
      'import React from "react"; export default function TerminalPane({terminal}) { return <section data-terminal-id={terminal.id}><h2>{terminal.tool}</h2><code>{terminal.cwd}</code></section>; }',
    }));
  } }],
});
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { default: App } = await import(pathToFileURL(output));
let reactRoot;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, name) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await act(async () => { await wait(80); });
    const value = await check(); if (value) return value;
  }
  throw new Error(`Timed out: ${name}\n${document.body.textContent.slice(-3000)}`);
}
const workspace = () => document.querySelector('.project-workspace:not([hidden])');
const button = (label, parent = workspace()) => [...parent.querySelectorAll('button')].find((item) => item.textContent.trim() === label);
async function click(element) { assert.ok(element, 'Expected control to exist'); await act(async () => { element.click(); }); }
async function selectProject(index) { await click([...document.querySelectorAll('.project-tabs [role="tab"]')][index]); }
async function field(element, text) {
  assert.ok(element);
  await act(async () => {
    const prototype = element.tagName === 'TEXTAREA' ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value').set.call(element, text);
    element.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
}
async function api(route, body) {
  let result;
  await act(async () => {
    const response = await nativeFetch(info.base + route, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'X-LayerCake-Token': info.token, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.ok(response.ok, `${route}: ${response.status}`); result = await response.json();
  });
  return result;
}
try {
  // Reset only this harness's disposable fixture so the workflow can be rerun.
  for (const terminal of await api('/api/terminals')) {
    if (terminal.running && !info.terminals.some((t) => t.id === terminal.id)) {
      await nativeFetch(`${info.base}/api/terminals/${terminal.id}/close`, { method: 'POST', headers: { 'X-LayerCake-Token': info.token } });
    }
  }
  await until(async () => (await api('/api/terminals')).filter((t) => t.running).length === 2, 'fixture reset');
  await api('/api/prefs', { activeProject: info.projects[0], openProjects: info.projects.slice(0, 2).map((dir, index) => ({ dir,
    navigation: { mode: 'sessions', lastTerminal: info.terminals[index].id, sessions: { filter: 'all', scope: 'project' } },
  })) });
  reactRoot = createRoot(document.getElementById('root'));
  await act(async () => { reactRoot.render(React.createElement(React.StrictMode, null, React.createElement(App))); });
  await until(() => workspace()?.querySelector('[data-terminal-id]'), 'restored terminal');
  assert.match(workspace().getAttribute('aria-label'), /shop$/);
  assert.equal(workspace().querySelector('[data-terminal-id]').dataset.terminalId, info.terminals[0].id);
  await selectProject(1);
  await until(() => workspace()?.querySelector('[data-terminal-id]')?.dataset.terminalId === info.terminals[1].id, 'second project terminal');
  assert.ok(workspace().textContent.includes(info.projects[1]));
  await click(await until(() => button('All sessions (2)', document), 'running session count'));
  const all = document.querySelector('.all-sessions');
  assert.equal(all.querySelectorAll('h3').length, 2);
  await click([...all.querySelectorAll('button')].find((item) => item.textContent.includes('Claude Code')));
  assert.match(workspace().getAttribute('aria-label'), /shop$/);
  assert.equal(workspace().querySelector('[data-terminal-id]').dataset.terminalId, info.terminals[0].id);
  console.log('PASS: restored project tabs and All sessions select the matching project and terminal together.');

  await click(button('Explorer'));
  const entry = await until(() => [...workspace().querySelectorAll('button.entry')].find((e) => e.title === path.join(info.projects[0], 'CLAUDE.md')), 'project file entry');
  await click(entry);
  await until(() => workspace().querySelector('.markdown')?.textContent.includes('marker 0'), 'project file');
  await click(button('Edit'));
  await field(workspace().querySelector('textarea'), '# Unsaved project A draft');
  await until(() => workspace().textContent.includes('Review changes'), 'dirty editor');
  await click(document.querySelector('.project-close'));
  await click(button('Keep project open', document.querySelector('[role="dialog"]')));
  assert.equal(workspace().querySelector('textarea').value, '# Unsaved project A draft');
  await selectProject(1);
  assert.match(workspace().getAttribute('aria-label'), /shop$/);
  assert.equal(workspace().querySelector('textarea').value, '# Unsaved project A draft');
  confirm = true;
  await selectProject(1);
  assert.match(workspace().getAttribute('aria-label'), /api$/);
  confirm = false;
  await selectProject(0);
  assert.equal(workspace().querySelector('textarea'), null);
  assert.ok(workspace().querySelector('.markdown').textContent.includes('marker 0'));
  console.log('PASS: canceling a project close keeps its draft; project switching protects dirty edits and restores the originating file.');

  await click(button('New session'));
  heldLaunch = new Promise((resolve) => { releaseLaunch = resolve; });
  await click(button('New Claude Code'));
  await until(() => button('New Claude Code')?.disabled, 'pending launch');
  await selectProject(1);
  await act(async () => { releaseLaunch(); });
  await until(() => document.querySelector('.project-tabs').textContent.includes('2 sessions'), 'background project launch');
  assert.match(workspace().getAttribute('aria-label'), /api$/);
  const terminals = await api('/api/terminals');
  assert.equal(terminals.filter((t) => t.running && t.cwd === info.projects[0]).length, 2);
  assert.equal(terminals.filter((t) => t.running && t.cwd === info.projects[1]).length, 1);
  console.log('PASS: a delayed launch retains its original working folder and leaves the newly selected project in front.');

  await click(button('+ Open project', document));
  const dialog = document.querySelector('[role="dialog"]');
  await field(dialog.querySelector('input'), info.projects[2]);
  await click(button('Open', dialog));
  await until(() => document.querySelectorAll('.project-tabs [role="tab"]').length === 3 && workspace()?.textContent.includes(info.projects[2]), 'second checkout workspace');
  assert.equal([...document.querySelectorAll('.project-tabs [role="tab"] strong')].filter((e) => e.textContent.includes('shop')).length, 2);
  assert.ok(document.querySelector('.project-tabs').textContent.includes(info.projects[0]));
  assert.ok(document.querySelector('.project-tabs').textContent.includes(info.projects[2]));
  console.log('PASS: opening a same-named checkout creates a separate workspace with disambiguated project tabs.');

  await selectProject(1);
  await click(document.querySelectorAll('.project-close')[1]);
  const close = document.querySelector('[role="dialog"]');
  assert.ok(close.textContent.includes('Move sessions to Windows Terminal'));
  await click(button('Keep project open', close));
  assert.equal(document.querySelectorAll('.project-tabs [role="tab"]').length, 3);
  const before = await api('/api/terminals');
  assert.equal(before.filter((t) => t.running).length, 3);
  await click(button('User Settings', document));
  assert.ok(workspace().textContent.includes('shared across projects'));
  assert.equal(document.querySelectorAll('.project-tabs [aria-selected="true"]').length, 0);
  console.log('PASS: closing a project exposes explicit session choices, and shared User Settings has separate navigation.');

  await selectProject(0);
  await click(button('Explorer'));
  await until(() => workspace().querySelector('.markdown')?.textContent.includes('marker 0'), 'remembered selected file');
  await until(() => document.title.includes(info.projects[0]), 'project window title');
  await act(async () => { await wait(300); });
  const prefs = await api('/api/prefs');
  assert.equal(prefs.openProjects.length, 3);
  assert.equal(prefs.activeProject, info.projects[0]);
  await act(async () => { reactRoot.unmount(); });
  reactRoot = createRoot(document.getElementById('root'));
  await act(async () => { reactRoot.render(React.createElement(App)); });
  await until(() => workspace()?.querySelector('.markdown')?.textContent.includes('marker 0'), 'file selection after reload');
  assert.equal(document.querySelectorAll('.project-tabs [role="tab"]').length, 3);
  console.log('PASS: a fresh app mount restores open projects, the active project, view, and selected file.');

  await selectProject(1);
  await until(() => workspace()?.querySelector('.watch-banner'), 'second project watch');
  await selectProject(0);
  await until(() => workspace()?.textContent.includes('Watching'), 'active configuration watch');
  await act(async () => { await fs.writeFile(path.join(info.fixture, 'home', '.claude', 'settings.json'), JSON.stringify({ model: `fixture-shared-${Date.now()}` })); });
  await until(() => workspace()?.textContent.includes('changed on disk'), 'shared settings change');
  await selectProject(1);
  assert.ok(workspace().querySelector('.project-notice')?.textContent.includes('Configuration changed in another workspace'));
  await selectProject(0);
  assert.ok(workspace().textContent.includes('changed on disk'));
  console.log('PASS: shared configuration invalidates affected workspaces and pending notices survive project switches.');

  for (let index = 0; index < 9; index += 1) await api('/api/scan', { dir: info.projects[2] });
  await selectProject(1);
  await click(button('Explorer'));
  await until(() => workspace().querySelector('.summary-bar'), 'expired scan recovery');
  const recovered = await until(() => [...workspace().querySelectorAll('button.entry')].find((e) => e.title === path.join(info.projects[1], 'CLAUDE.md')), 'recovered project file');
  await click(recovered);
  await until(() => workspace().querySelector('.markdown')?.textContent.includes('marker 1'), 'correct recovered file');
  console.log('PASS: returning to an evicted scan reacquires the selected project without changing its running terminal.');

  if (info.savedSession) {
    await selectProject(0);
    await click(button('New session'));
    await click(button('All projects'));
    const savedRow = await until(() => [...workspace().querySelectorAll('button.s-row')].find((e) => e.textContent.includes('Finished fixture in another checkout')), 'saved chat from another project');
    await click(savedRow);
    const resume = await until(() => button('Open project and resume here'), 'cross-project resume');
    await click(resume);
    await until(() => workspace().querySelector('[data-terminal-id]') && workspace().getAttribute('aria-label').endsWith(info.projects[2]), 'resumed checkout workspace');
    const resumed = (await api('/api/terminals')).find((t) => t.running && t.sessionId === info.savedSession);
    assert.equal(resumed.cwd, info.projects[2]);
    await click(document.querySelectorAll('.project-close')[2]);
    await click(button('End sessions and close', document.querySelector('[role="dialog"]')));
    await until(() => document.querySelectorAll('.project-tabs [role="tab"]').length === 2, 'project close completion');
    const after = await api('/api/terminals');
    assert.ok(after.some((t) => t.id === info.terminals[0].id && t.running));
    assert.ok(after.some((t) => t.id === info.terminals[1].id && t.running));
    assert.ok(!after.some((t) => t.id === resumed.id && t.running));
    console.log('PASS: history resumes in its own checkout, and closing that project ends only its sessions.');
  }
} finally {
  if (reactRoot) await act(async () => { reactRoot.unmount(); });
  dom.window.close(); globalThis.fetch = nativeFetch;
}
