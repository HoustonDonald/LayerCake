/**
 * The page key for this server's run (#189, #198). It is not in our HTML, which
 * anything able to connect to the port can read, another signed-in Windows user
 * included. The launch that opens this window puts it in the address after #t=
 * (a part no request carries); it is taken out of the address bar at once and
 * kept in sessionStorage, for this tab only, so a reload still has it. Each run
 * of the server has its own key and its own port (a new origin), so a key a
 * stranger could ever read from this tab is a dead one. Without it, every /api
 * call answers 403 with a message saying how to open LayerCake.
 */
const KEY_STORE = 'layercake-key';
/**
 * True when this window was opened to ask which sessions to keep as LayerCake
 * closes (#205): the executable adds `close=1` beside the key. Read here,
 * before the address is stripped below.
 */
export const CLOSE_VIEW = /(?:^#|&)close=1(?:&|$)/.test(window.location.hash);
const TOKEN = (() => {
  const fromAddress = /(?:^#|&)t=([0-9a-f]{64})(?:&|$)/.exec(window.location.hash)?.[1];
  if (fromAddress) {
    try {
      sessionStorage.setItem(KEY_STORE, fromAddress);
    } catch {
      /* storage refused: this page load still has it */
    }
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    return fromAddress;
  }
  try {
    return sessionStorage.getItem(KEY_STORE) || '';
  } catch {
    return '';
  }
})();

async function request(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { ...(options.headers || {}), 'X-LayerCake-Token': TOKEN },
  });
  const text = await res.text();
  let payload;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`Unexpected response from server (${res.status})`);
  }
  if (!res.ok) {
    // The code and details ride along, so a caller can act on a refusal (the
    // command keys a settings edit changed, #19) instead of only showing it.
    const err = new Error(payload?.message || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = payload?.code || null;
    err.details = payload?.details || null;
    if (err.code === 'ESCANGONE') {
      const scanId = new URL(url, window.location.href).searchParams.get('scanId') ||
        (typeof options.body === 'string' ? JSON.parse(options.body).scanId : null);
      if (scanId) window.dispatchEvent(new CustomEvent('layercake-scan-expired', { detail: scanId }));
    }
    throw err;
  }
  return payload;
}

/** The page's preferences, kept in LayerCake's data folder (#198). */
export function getPrefs() {
  return request('/api/prefs');
}

export function openExternalLink(url) {
  return request('/api/open-external', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url }),
  });
}

export function savePrefs(patch) {
  return request('/api/prefs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
}

/** Automatic session naming (#221): what is on, what it has used, and why it is not naming. */
export function getNaming() {
  return request('/api/naming');
}

/** `action` is "rename" with a title, or "auto" to hand the name back to automatic naming. */
export function setSessionName(tool, sessionId, action, title) {
  return request(`/api/session-name/${tool}/${encodeURIComponent(sessionId)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action, title }),
  });
}

export function getToolUpdates() {
  return request('/api/tool-updates');
}

export function applyToolUpdate(tool) {
  return request(`/api/tool-updates/${encodeURIComponent(tool)}`, { method: 'POST' });
}

export function attachClaudeSession(sessionId, scanId) {
  return request(`/api/session/${encodeURIComponent(sessionId)}/attach`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scanId }),
  });
}

export function getManifest() {
  return request('/api/manifest');
}

function query(url, params) {
  const search = new URLSearchParams(Object.entries(params).filter(([, value]) => value));
  return request(search.size ? `${url}?${search}` : url);
}

export function getCodexConfig(scanId) {
  return query('/api/codex/config', { scanId });
}

export function getClaudeUserConfig(file) {
  return query('/api/claude/user-config', { file });
}

export function listCodexSessions(scanId, cursor) {
  return query('/api/codex/sessions', { scanId, cursor });
}

/** The rules behind a terminal tab's state (#207), served so the page shows them rather than restating them. */
export function getTerminalStates() {
  return request('/api/terminal-states');
}

/** The running sessions and whether each can be kept, for the chooser shown as LayerCake closes (#205). */
export function getClosing() {
  return request('/api/close');
}

/** The chooser's answer: the terminals to keep, or `cancel` to go back to LayerCake. */
export function answerClosing(body) {
  return post('/api/close', body);
}

export function listTerminals() {
  return request('/api/terminals');
}

export function startTerminal({ scanId, tool, resume, report, external }) {
  const screen = external ? { width: window.screen.availWidth, height: window.screen.availHeight } : null;
  return post('/api/terminals', { scanId, tool, resume, report, external, screen });
}

export function terminalAction(id, action, body = {}) {
  return post(`/api/terminals/${encodeURIComponent(id)}/${action}`, body);
}

export function watchTerminal(id, handlers) {
  return openEventStream(`/api/terminals/${encodeURIComponent(id)}/stream`, {
    label: 'Terminal', endedMessage: 'Terminal connection closed.', ...handlers,
  });
}

export function scan(dir) {
  return request('/api/scan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dir }),
  });
}

export function getScanStatus(scanId) {
  return request(`/api/scan/${encodeURIComponent(scanId)}`);
}

export function readFile(scanId, filePath) {
  return request(`/api/file?scanId=${encodeURIComponent(scanId)}&path=${encodeURIComponent(filePath)}`);
}

export function getFlatten(scanId, kind) {
  return request(`/api/flatten?scanId=${encodeURIComponent(scanId)}&kind=${encodeURIComponent(kind)}`);
}

function post(url, body) {
  return request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function writeFile({ scanId, path, content, expectedMtime, acknowledgeExecutable }) {
  return post('/api/write', { scanId, path, content, expectedMtime, acknowledgeExecutable });
}

/** #15: a new file at a place the scan offered (createId), from a template. */
export function createFile({ scanId, createId, name, ext, acknowledgeExecutable }) {
  return post('/api/create', { scanId, createId, name, ext, acknowledgeExecutable });
}

/** #15: deletes a scanned file after a snapshot that holds it. */
export function deleteFile({ scanId, path, expectedMtime }) {
  return post('/api/delete', { scanId, path, expectedMtime });
}

export function createSnapshot(scanId, label) {
  return post('/api/snapshot', { scanId, label });
}

export function listSnapshots() {
  return request('/api/snapshots');
}

export function getSnapshot(id) {
  return request(`/api/snapshot/${encodeURIComponent(id)}`);
}

/** With a scanId, each row also says whether a restore under that scan would put it back. */
export function compareSnapshot(id, scanId) {
  const q = scanId ? `?scanId=${encodeURIComponent(scanId)}` : '';
  return request(`/api/snapshot/${encodeURIComponent(id)}/compare${q}`);
}

export function getSnapshotFile(id, filePath) {
  return request(
    `/api/snapshot/${encodeURIComponent(id)}/file?path=${encodeURIComponent(filePath)}`
  );
}

export function restore(scanId, id, paths) {
  return post('/api/restore', { scanId, id, paths });
}

/**
 * Opens a Server-Sent Events stream and hands each event to onEvent(name,
 * payload). Returns a function that stops it.
 *
 * Read with fetch and a stream reader rather than EventSource, because
 * EventSource cannot set a request header. The only alternative would be
 * putting the session token in the query string, where it would end up in
 * browser history and any future access log. Hand-parsing eight lines of SSE
 * framing is the cheaper half of that trade.
 *
 * onError is called for a refused stream and for a dropped or ended
 * connection, never for an abort the caller asked for.
 */
function openEventStream(url, { onEvent, onError, label, endedMessage }) {
  const controller = new AbortController();

  (async () => {
    let res;
    try {
      res = await fetch(url, { headers: { 'X-LayerCake-Token': TOKEN }, signal: controller.signal });
    } catch (err) {
      if (!controller.signal.aborted) onError?.(err.message || `${label} connection failed`);
      return;
    }

    if (!res.ok) {
      // A refusal is an ordinary JSON body, not a stream. Its status and code
      // ride along as a second argument, so a caller can tell a restarted
      // server (403) from an expired scan (ESCANGONE).
      let message = `${label} failed (${res.status})`;
      let code = null;
      try {
        const payload = await res.json();
        if (payload?.message) message = payload.message;
        code = payload?.code || null;
      } catch {
        /* keep the status-based message */
      }
      onError?.(message, { status: res.status, code });
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        // SSE frames end with a blank line. Anything after the last one is a
        // partial frame and stays in the buffer until the rest arrives.
        let split = buffer.indexOf('\n\n');
        while (split !== -1) {
          const frame = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          const parsed = parseFrame(frame);
          if (parsed) onEvent(parsed.event, parsed.payload);
          split = buffer.indexOf('\n\n');
        }
      }
      if (!controller.signal.aborted) onError?.(endedMessage);
    } catch (err) {
      if (!controller.signal.aborted) onError?.(err.message || `${label} connection lost`);
    }
  })();

  return () => controller.abort();
}

/** One SSE frame to { event, payload }. Comment-only frames (the keepalive) give null. */
function parseFrame(frame) {
  let event = null;
  const dataLines = [];
  for (const line of frame.split('\n')) {
    if (line.startsWith(':')) continue;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
  }
  if (!event || dataLines.length === 0) return null;
  try {
    return { event, payload: JSON.parse(dataLines.join('\n')) };
  } catch {
    return null;
  }
}

/**
 * Subscribes to filesystem events for a scan. Returns a function that stops it.
 * All three callbacks are optional.
 */
export function watchScan(scanId, { onReady, onChange, onError } = {}) {
  return openEventStream(`/api/watch?scanId=${encodeURIComponent(scanId)}`, {
    label: 'Watch',
    // The server only ends the stream when the scan is evicted or it shuts
    // down. Either way the client's view is stale and should say so.
    endedMessage: 'Watch stream ended. Re-scan to resume.',
    onError,
    onEvent: (event, payload) => {
      // 'coverage' is a newer 'ready': a share-side folder is polled, so whether
      // its share answers is known only after the stream opens, and can change.
      if (event === 'ready' || event === 'coverage') onReady?.(payload);
      else if (event === 'change') onChange?.(payload);
    },
  });
}

/* ---------------------------------------------------------------- sessions */

export function listSessions(dir) {
  return request(dir ? `/api/sessions?dir=${encodeURIComponent(dir)}` : '/api/sessions');
}

/** With a scan, the answer says whether the session can be resumed from that project (#204). */
export function getSession(id, scanId) {
  const q = scanId ? `?scanId=${encodeURIComponent(scanId)}` : '';
  return request(`/api/session/${encodeURIComponent(id)}${q}`);
}

export function getTurn(id, n) {
  return request(`/api/session/${encodeURIComponent(id)}/turn/${encodeURIComponent(n)}`);
}

export function getHistory(id) {
  return request(`/api/history/${encodeURIComponent(id)}`);
}

/** Spends Claude usage. Only ever from a click; the one other spender is automatic naming, on the server. */
export function summarizeSession(id) {
  return post(`/api/session/${encodeURIComponent(id)}/summarize`, {});
}

export function getUsage() {
  return request('/api/usage');
}

/* ------------------------------------------------------------------ castle */

/**
 * The Castle's live stream (#159): a "map" frame on connect and whenever the
 * map changes, "state" frames when a room or unit changes, "log" frames with
 * the latest events, and a "ping" every 30 s so a quiet castle can be told
 * from a dead stream.
 */
export function followCastle(scanId, { onMap, onState, onLog, onPing, onError, tool = 'all' } = {}) {
  return openEventStream(`/api/castle/stream?scanId=${encodeURIComponent(scanId)}&tool=${encodeURIComponent(tool)}`, {
    label: 'Castle stream',
    endedMessage: 'The castle stream ended.',
    onError,
    onEvent: (event, payload) => {
      if (event === 'map') onMap?.(payload);
      else if (event === 'state') onState?.(payload);
      else if (event === 'log') onLog?.(payload);
      else if (event === 'ping') onPing?.(payload);
      else if (event === 'error') onError?.(payload?.message || 'Castle stream error', { status: null, code: null });
    },
  });
}

/** A room's recent files (paths only), for the detail drawer. */
export function getCastleRoom(scanId, room, tool) {
  return query('/api/castle/room', { scanId, room, tool });
}

export function reloadCastleMap(scanId, tool) {
  return post('/api/castle/reload', { scanId, tool });
}

/** Live state for one session: small updates, never content. */
export function followSession(id, { onUpdate, onError } = {}) {
  return openEventStream(`/api/session/${encodeURIComponent(id)}/stream`, {
    label: 'Session stream',
    endedMessage: 'Session stream ended.',
    onError,
    onEvent: (event, payload) => {
      if (event === 'update') onUpdate?.(payload);
      else if (event === 'error') onError?.(payload?.message || 'Session stream error');
    },
  });
}
