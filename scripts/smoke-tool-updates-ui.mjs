/** DOM controls against an isolated updater HTTP fixture, not a rendered-window check.
 * Start `node scripts/smoke-tool-updates.mjs --serve` first. Uses the optional
 * dist/ui-test-deps jsdom installation documented in smoke-projects-ui.mjs.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const info = JSON.parse(await fs.readFile(path.join(root, 'dist/update-feature/fixture.json'), 'utf8'));
const { JSDOM } = await import(pathToFileURL(path.join(root, 'dist/ui-test-deps/node_modules/jsdom/lib/api.js')));
const dom = new JSDOM('<div id="root"></div>', { url: info.url, pretendToBeVisual: true });
for (const name of ['window', 'document', 'HTMLElement', 'Node']) globalThis[name] = dom.window[name];
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const nativeFetch = globalThis.fetch;
globalThis.fetch = (url, options) => nativeFetch(new URL(url, info.base), options);
const output = path.join(root, 'dist/update-feature/ui-under-test.mjs');
await build({ entryPoints: [path.join(root, 'client/components/ToolUpdates.jsx')], outfile: output,
  bundle: true, platform: 'node', format: 'esm', external: ['react', 'react-dom/client'],
  define: { 'process.env.NODE_ENV': '"development"' } });
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { default: ToolUpdates } = await import(pathToFileURL(output));
const ui = createRoot(document.getElementById('root'));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, label) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    await act(async () => { await wait(80); });
    if (await check()) return;
  }
  throw new Error(`Timed out: ${label}. ${document.body.textContent}`);
}
async function api(route, body) {
  const response = await nativeFetch(info.base + route, { method: body ? 'POST' : 'GET',
    headers: { 'X-LayerCake-Token': info.token, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined });
  assert.ok(response.ok, `${route}: ${response.status}`);
  return response.json();
}
try {
  await api('/api/prefs', { autoUpdateClaude: false, autoUpdateCodex: false });
  await act(async () => { ui.render(React.createElement(ToolUpdates)); });
  const checkboxes = () => [...document.querySelectorAll('input[type=checkbox]')];
  await until(() => checkboxes().length === 2 && checkboxes().every((item) => !item.disabled), 'preferences loaded');
  assert.ok(checkboxes().every((item) => !item.checked), 'Both automatic options start unchecked');
  await act(async () => { checkboxes()[1].click(); });
  await until(async () => (await api('/api/prefs')).autoUpdateCodex === true && checkboxes()[1].checked, 'Codex preference saved');
  assert.equal((await api('/api/prefs')).autoUpdateClaude, false, 'Enabling Codex does not enable Claude');
  await until(() => document.querySelectorAll('.tool-update-result')[1].textContent.includes('Update command completed') ||
    document.querySelectorAll('.tool-update-result')[1].textContent.includes('Installed version changed'), 'Codex result rendered');
  await act(async () => { checkboxes()[1].click(); });
  await until(async () => (await api('/api/prefs')).autoUpdateCodex === false, 'automatic checks disabled');
  await act(async () => { document.querySelectorAll('button')[0].click(); });
  await until(async () => (await api('/api/tool-updates')).claude.checkedAt, 'manual Claude update completed');
  assert.equal((await api('/api/prefs')).autoUpdateClaude, false, 'Manual check leaves automatic preference off');
  await until(() => document.querySelectorAll('.tool-update-result')[0].textContent.includes('Last attempt'), 'last attempt rendered');
  assert.match(document.body.textContent, /Close external terminals before updating/);
  console.log('PASS: DOM controls save independent provider options, render real HTTP updater results, disable automatic checks, and run a manual update without opting in.');
} finally {
  await api('/api/prefs', { autoUpdateClaude: false, autoUpdateCodex: false }).catch(() => {});
  await act(async () => { ui.unmount(); });
  dom.window.close();
}
