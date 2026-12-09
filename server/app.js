/**
 * LayerCake server. Localhost only, no outbound network.
 *
 * Security posture:
 *  - Binds 127.0.0.1. Never 0.0.0.0.
 *  - Answers only to its own Host header, on every route, so a DNS rebinding
 *    page cannot read the HTML and the token in it as same-origin.
 *  - /api/file, /api/write and /api/delete only touch a path that a prior scan
 *    discovered. The scan result is the allowlist, so none is a general purpose
 *    file reader or writer even though scan input is a directory the user typed.
 *    /api/create takes an option the scan offered, never a path (#15).
 *  - Credential files are excluded at scan time and refused again at read and
 *    write time.
 *  - Every /api route requires the per-start session token, which is served
 *    only inside our own HTML. See security.js for why writes made that
 *    necessary when reads did not.
 *  - Every edit, delete and restore is preceded by an automatic snapshot, and
 *    edits land atomically. A create never replaces a file, so it takes none.
 *
 * This module builds the app and never listens on import. Two entries use it:
 * server/index.js serves the client from public/ on disk (npm start, the
 * launcher, the smoke test), and desktop/main.js serves it from assets embedded
 * in the single executable. The routes, guards and allowlist are this one
 * function in both; only where the static files come from differs.
 */

import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';

import { resolveConfigHome, resolveLineage, resolveUserSettings } from './scan.js';
import { flatten } from './flatten.js';
import { readForDisplay } from './readfile.js';
import {
  NOT_RESTORABLE,
  createFile,
  createOptions,
  deleteFile,
  editFile,
  restorableWhenAbsent,
  restoreSnapshotFiles,
} from './writefile.js';
import { DEBOUNCE_MS, watchLineage } from './watch.js';
import {
  RETENTION_DAYS,
  compareSnapshot,
  createSnapshot,
  listSnapshots,
  readManifest,
  readSnapshotFile,
} from './snapshot.js';
import { MAX_FILE_BYTES, isSecret, describeError, writePolicy } from './safety.js';
import { readPrefs, updatePrefs } from './appdata.js';
import { hostGuard, keyProof, originGuard, portOf, requireToken } from './security.js';
import { TERMINAL_STATES, attachableSession, nameTerminals, registerSessionRoutes, resumableSession, terminalStates } from './session-routes.js';
import { createNaming } from './naming.js';
import { registerNameRoutes } from './name-routes.js';
import { closeCastleStreamsFor, registerCastleRoutes } from './castle-routes.js';
import { codexActivity, listLaunches, registerIngestRoutes } from './ingest.js';
import { attachClaude, launchClaude, launchExternal, prepareClaude } from './launch.js';
import { codexConfig, codexResume, codexThreads, prepareCodex } from './codex.js';
import { closeTerminals, endTerminal, findTerminal, listTerminals, registerTerminalRoutes, setProviderSource, startTerminal } from './terminal.js';
import { createToolUpdates } from './tool-updates.js';
import { openExternal } from './external.js';

/** How long a hand-off waits for the embedded process to exit before giving up (#205). */
const HANDOFF_EXIT_MS = 5000;
import {
  CLAUDE_DIR_FILE_TARGETS,
  CLAUDE_DIR_TREES,
  DIR_FILE_TARGETS,
  claudeHome,
  claudeHomeSource,
  globalConfigFile,
  homeDir,
  legacyGlobalConfigFile,
  managedCandidates,
  managedDropInDir,
  managedFolderTargets,
  remoteSettingsFile,
  rootState,
  snapshotRoot,
} from './paths.js';
import { registryPolicyKeys } from './policy.js';

export const HOST = '127.0.0.1';
export { closeTerminals };

/** A non-empty string, and nothing that merely stringifies to one. */
const isText = (v) => typeof v === 'string' && v.length > 0;


// The state below is per process, not per app: one process serves one app.

/** scanId -> { lineage, allowed:Map<string,entry>, createdAt } . Bounded to MAX_SCANS. */
const scans = new Map();
const MAX_SCANS = 8;
let scanSeq = 0;

/**
 * Open /api/watch streams, so an evicted scan can take its watchers with it.
 * Bounded because each stream holds a directory handle per watched directory
 * and polls every share-side one, and a tab that never closes should not be
 * able to accumulate them.
 */
const watchStreams = new Set();
const MAX_WATCH_STREAMS = 4;
const WATCH_KEEPALIVE_MS = 30000;

function closeStreamsFor(scanId) {
  for (const stream of [...watchStreams]) {
    if (stream.scanId === scanId) stream.close();
  }
  // The Castle takes its project from the scan too (#159), so an evicted scan
  // ends its streams; the page reconnects under its current scan.
  closeCastleStreamsFor(scanId);
}

/** Windows paths are case insensitive, so allowlist lookups are normalized. */
function allowKey(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function registerScan(lineage) {
  scanSeq += 1;
  const scanId = `scan-${scanSeq}`;
  // The full entry is kept, not just the path: a write takes its category from
  // the scan result, so a request cannot relabel a hook as a note to dodge the
  // executable-content acknowledgement.
  const allowed = new Map();
  for (const level of lineage.levels) {
    for (const entry of level.entries) {
      if (entry.type === 'file') allowed.set(allowKey(entry.absPath), entry);
    }
  }
  // What this scan offers to create (#15), kept like the allowlist: a create
  // names an option by id, and the path comes from here, never the request.
  scans.set(scanId, { lineage, allowed, creatable: createOptions(lineage), createdAt: Date.now() });
  while (scans.size > MAX_SCANS) {
    const oldest = [...scans.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
    scans.delete(oldest[0]);
    // The watcher holds its own reference to the lineage, so it would happily
    // keep reporting changes for a scan the API can no longer resolve. Close it
    // with the scan rather than leaving orphaned directory handles behind.
    closeStreamsFor(oldest[0]);
  }
  return scanId;
}

/**
 * Builds the app. `staticFiles` is where the client comes from (diskStatic or
 * memoryStatic below); `key` is this run's page key (newRunKey in appdata.js,
 * #189, #198), which every /api request must present. The port is not needed
 * here: a server may bind port 0, and the guards read the port each request
 * arrived on (portOf in security.js). `ingest` is the reporting listener's
 * state from listenIngest below (#200): launches need it. `build` is which
 * LayerCake this is (build.js, #236), served in the manifest.
 */
export function createApp({ staticFiles, key, ingest = { port: null, error: 'not started' }, build = null }) {
  if (!/^[0-9a-f]{64}$/.test(String(key || ''))) throw new Error('createApp needs the page key (newRunKey in appdata.js)');
  // Where Claude Code's home is, for the session routes before the first scan
  // (#64). In the background: a home on a slow share must not delay startup.
  resolveConfigHome().catch(() => {});
  const app = express();
  const toolUpdates = createToolUpdates();
  app.locals.toolUpdates = toolUpdates;
  // Automatic session names (#221): off until chosen, and started by listen().
  const showName = (tool, sessionId) => nameTerminals(listTerminals().filter((t) => t.tool === tool && t.sessionId === sessionId));
  const naming = createNaming({
    onNamed: (tool, sessionId) => { void showName(tool, sessionId).catch(() => {}); },
    onCodexThread: (sessionId, source) => {
      setProviderSource('codex', sessionId, source);
      void showName('codex', sessionId).catch(() => {});
    },
  });
  app.locals.naming = naming;
  // First, and on every route including the HTML: see hostGuard for why this
  // one, unlike the origin guard below, must not be scoped to /api.
  app.use(hostGuard());
  // A browser checking a service worker for an update sends Service-Worker:
  // script. We register none, so one only exists if something else answered
  // on this port once and planted it in the window's profile, where it would
  // rewrite our pages on every later visit (#190). Not found, and the site's
  // storage cleared, which takes the worker with it (and the page key the
  // page kept; the next launch hands it over again).
  app.use((req, res, next) => {
    if (!req.get('service-worker')) return next();
    res.set('Clear-Site-Data', '"storage"').status(404).type('text').send('Not found.');
  });
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // There is no reason to be framed at all.
    res.setHeader('X-Frame-Options', 'DENY');
    // img-src and media-src: rendered markdown (a Claude reply, a CLAUDE.md)
    // can contain ![x](https://host/?d=...), and without these the browser
    // fetches it: an outbound request, and the classic exfiltration channel
    // for text a model was tricked into writing. Only our own origin and data:.
    // The rest (#190): scripts and requests only from this origin, so a script
    // that got in some other way can neither load more nor send anything out;
    // no workers, plugins, <base> or foreign form targets. Styles may be inline
    // (React sets style attributes).
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'; " +
        "connect-src 'self'; font-src 'self' data:; worker-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
    );
    next();
  });

  // Both guards are scoped to /api, and deliberately NOT to the HTML routes.
  //
  // A top-level navigation carries Sec-Fetch-Site: cross-site whenever the user
  // arrives from anywhere that is not this origin, including a bookmark, a link,
  // or Chrome's new tab page. Refusing those refuses the app itself, which is
  // exactly what happened the first time this was wired up.
  //
  // Leaving the HTML open costs nothing: it holds no secret (#189). The page
  // key, which only our own window is handed, is what gates every /api route.
  //
  // The launch's challenge (#189, #190), outside /api because the launch must
  // not send the key to a server it has not yet verified: it sends a random
  // nonce and checks the answer against its own key.
  app.get('/hello', (req, res) => {
    const nonce = String(req.query.nonce || '');
    if (!/^[0-9a-f]{32,128}$/.test(nonce)) return res.status(400).json({ message: 'A hex nonce is required.', code: 'ENONCE' });
    res.set('Cache-Control', 'no-store').json({ app: 'LayerCake', proof: keyProof(key, portOf(req), nonce) });
  });
  app.use('/api', originGuard());
  app.use('/api', requireToken(key));
  // Bodies are parsed only after the guards above (#229): a caller without the
  // page key is refused before up to 8 MB of its JSON is read and parsed. No
  // route outside /api takes a body. The limit must clear MAX_WRITE_BYTES with
  // room for JSON escaping, or a write inside the documented 2 MB cap would be
  // rejected by the body parser instead.
  app.use('/api', express.json({ limit: '8mb' }));

  app.post('/api/open-external', async (req, res) => {
    try { res.json(await openExternal(req.body?.url)); }
    catch (err) { sendError(res, err); }
  });

  /**
   * The page's preferences (#198): last and recent folders, mutes, the notify
   * choice. Kept in LayerCake's data folder because each run is a new origin
   * and the browser's storage starts empty; checked field by field in
   * appdata.js. A mute filters nothing the server sends (#13); askOnClose
   * controls executable close (#205), and automatic CLI update choices control the scheduler (#225).
   */
  app.get('/api/prefs', async (req, res) => {
    try {
      res.json(await readPrefs());
    } catch (err) {
      sendError(res, err);
    }
  });
  app.post('/api/prefs', async (req, res) => {
    try {
      const prefs = await updatePrefs(req.body);
      // Waited for, so turning naming off has taken effect when this answers.
      await naming.sync();
      res.json(prefs);
      void toolUpdates.sync().catch(() => {});
    } catch (err) {
      sendError(res, err);
    }
  });

  app.get('/api/naming', async (_req, res) => {
    try { res.json(await naming.status()); } catch (err) { sendError(res, err); }
  });
  registerNameRoutes(app, { naming, showName });

  app.get('/api/tool-updates', async (_req, res) => {
    try { res.json(await toolUpdates.status()); } catch (err) { sendError(res, err); }
  });
  app.post('/api/tool-updates/:tool', async (req, res) => {
    try { res.status(202).json(await toolUpdates.request(req.params.tool)); } catch (err) { sendError(res, err); }
  });

  /** The scan manifest, so the UI can show exactly what will be probed. */
  app.get('/api/manifest', (req, res) => {
    res.json({
      // Which LayerCake is serving (build.js, #236), for the page to show.
      app: build,
      platform: process.platform,
      home: homeDir(),
      // Claude Code's configuration home and where it came from (#7): the user
      // level, plugins, session data and .claude.json all follow CLAUDE_CONFIG_DIR.
      claudeHome: claudeHome(),
      claudeHomeSource: claudeHomeSource(),
      globalConfigFile: globalConfigFile(),
      directoryTargets: DIR_FILE_TARGETS.map((t) => t.name),
      claudeDirFiles: CLAUDE_DIR_FILE_TARGETS.map((t) => t.name),
      claudeDirTrees: CLAUDE_DIR_TREES.map((t) => ({
        name: t.name,
        maxDepth: t.maxDepth,
        extensions: t.exts,
      })),
      managedCandidates: managedCandidates(),
      // The rest of the managed tier (#147): this platform's folder, its
      // drop-ins, the server-managed cache, and the registry values.
      managedFolder: managedFolderTargets().map(({ file, category }) => ({ file, category })),
      managedDropInDir: managedDropInDir(),
      remoteSettingsFile: remoteSettingsFile(),
      registryPolicy: registryPolicyKeys(),
      homeExtras: [
        legacyGlobalConfigFile(),
        globalConfigFile(),
        path.join(homeDir(), 'CLAUDE.md'),
        path.join(claudeHome(), 'plugins'),
      ],
      neverRead: writePolicy().neverWritten,
      // Stated rather than implied, so the UI can show the write policy instead of
      // the user discovering it from a 403. Derived from the guards themselves.
      write: {
        ...writePolicy(),
        // Reported, not thrown, so a refused store (#88) reads as a message
        // rather than as a page with no write policy at all.
        snapshotRoot: rootState(snapshotRoot).root,
        snapshotRootError: rootState(snapshotRoot).error,
        rules: [
          'Only files discovered by the current scan can be written or deleted.',
          'Nothing inside the plugin cache is edited, deleted, created or restored: Claude Code replaces it when a plugin updates.',
          'New files are created only at a user or directory level, at places the scan offers, from a template, and never over an existing file.',
          'A delete takes a snapshot first and is refused unless that snapshot holds the file.',
          'A file gone from disk can be restored from a snapshot only where the current scan would list it, and is created, never written over.',
          'Every edit, delete and restore is preceded by an automatic snapshot, and edits land via temp file plus rename. A create replaces nothing, so it takes none.',
          'Invalid JSON or YAML is refused; malformed markdown frontmatter is a warning only.',
          'Claude Code loads memory and settings at session start, so a running session is unaffected until restart.',
        ],
      },
    });
  });

  app.post('/api/scan', async (req, res) => {
    const dir = String(req.body?.dir || '').trim();
    if (!dir) return res.status(400).json({ message: 'dir is required', code: 'EBADREQUEST' });
    try {
      const lineage = await resolveLineage(dir);
      const scanId = registerScan(lineage);
      res.json({ scanId, ...lineage, creatable: scans.get(scanId).creatable });
    } catch (err) {
      res.status(500).json({ message: err.message, ...describeError(err) });
    }
  });

  // A project identity outlives the bounded scan cache. Switching workspaces
  // checks this cheap lease before using its cached allowlist again.
  app.get('/api/scan/:id', (req, res) => {
    const entry = scans.get(req.params.id);
    if (!entry) return res.status(404).json({ message: 'Unknown or expired scan. Re-scan the directory.', code: 'ESCANGONE' });
    res.json({ scanId: req.params.id, projectDir: entry.lineage.projectDir });
  });

  app.get('/api/file', async (req, res) => {
    const scanId = String(req.query.scanId || '');
    const target = String(req.query.path || '');
    const scan = scans.get(scanId);
    if (!scan) return res.status(404).json({ message: 'Unknown or expired scan. Re-scan the directory.', code: 'ESCANGONE' });
    if (!target) return res.status(400).json({ message: 'path is required', code: 'EBADREQUEST' });
    if (!scan.allowed.has(allowKey(target))) {
      return res.status(403).json({
        message: 'Path is not part of this scan result. Only files discovered by the scan can be opened.',
        code: 'ENOTINSCAN',
      });
    }
    if (isSecret(target)) {
      return res.status(403).json({ message: 'Credential file. Never read by this tool.', code: 'EREDACTED' });
    }
    const result = await readForDisplay(path.resolve(target));
    res.json(result);
  });

  app.get('/api/flatten', async (req, res) => {
    const scanId = String(req.query.scanId || '');
    const kind = String(req.query.kind || 'claude-md');
    const scan = scans.get(scanId);
    if (!scan) return res.status(404).json({ message: 'Unknown or expired scan. Re-scan the directory.', code: 'ESCANGONE' });
    try {
      const result = await flatten(scan.lineage, kind);
      res.json(result);
    } catch (err) {
      res.status(err.status || 500).json({ message: err.message });
    }
  });

  /**
   * Live filesystem events for a scan, as Server-Sent Events.
   *
   * The payload is paths and verbs only, never file content. Reading a body still
   * goes through /api/file and its allowlist check, so this route cannot be used
   * to sidestep it: the most it can tell you is that something in a directory the
   * scan already reported has moved.
   *
   * The client reads this with fetch plus a stream reader rather than EventSource,
   * because EventSource cannot set a request header and the session token is not
   * going in a query string where it would land in logs and history. That is also
   * why the wire format is hand-written rather than delegated to a library: it is
   * eight lines of text framing, and the consumer is ours.
   */
  app.get('/api/watch', (req, res) => {
    const scanId = String(req.query.scanId || '');
    const scan = scans.get(scanId);
    if (!scan) {
      return res.status(404).json({ message: 'Unknown or expired scan. Re-scan the directory.', code: 'ESCANGONE' });
    }
    if (watchStreams.size >= MAX_WATCH_STREAMS) {
      return res.status(429).json({
        message: `Already watching on ${MAX_WATCH_STREAMS} connections. Close another LayerCake tab.`,
        code: 'ETOOMANY',
      });
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    // Without this the first event can sit in Node's buffer until enough bytes
    // accumulate, which on a quiet filesystem is never.
    res.flushHeaders();

    const send = (event, payload) => {
      if (res.writableEnded) return false;
      return res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    const watcher = watchLineage(
      scan.lineage,
      (changes) => {
        send('change', { changes, at: new Date().toISOString() });
      },
      // Coverage moves after ready: the first poll round settles whether a share
      // answers, a share can drop or come back at any time after, and a native
      // watch can fail. Same shape as ready, so it reads as a newer one.
      (coverage) => {
        send('coverage', { scanId, ...coverage, debounceMs: DEBOUNCE_MS });
      }
    );

    // Says what is covered AND what is not. A UI that claims to be watching while
    // silently skipping an ancestor, or a share that stopped answering, is worse
    // than one that does not watch at all, because it converts "no events" into
    // false reassurance.
    send('ready', { scanId, ...watcher.coverage(), debounceMs: DEBOUNCE_MS });

    // A comment line costs two bytes and proves the socket is still alive, which
    // is how the client distinguishes "nothing has changed" from "the server went
    // away". Without it a dead server looks exactly like a quiet filesystem.
    const keepalive = setInterval(() => {
      if (!res.writableEnded) res.write(': keepalive\n\n');
    }, WATCH_KEEPALIVE_MS);

    const stream = {
      scanId,
      closed: false,
      close() {
        if (this.closed) return;
        this.closed = true;
        clearInterval(keepalive);
        watcher.close();
        watchStreams.delete(this);
        if (!res.writableEnded) res.end();
      },
    };
    watchStreams.add(stream);

    // Covers the tab closing, a reload, and the fetch being aborted by the client
    // when it re-scans. All three arrive here as a closed request.
    req.on('close', () => stream.close());
    return undefined;
  });

  /** Resolves a scan plus one of its entries, or throws an HTTP-shaped error. */
  function requireEntry(scanId, target) {
    const scan = scans.get(scanId);
    if (!scan) {
      const err = new Error('Unknown or expired scan. Re-scan the directory.');
      err.status = 404;
      err.code = 'ESCANGONE';
      throw err;
    }
    const entry = scan.allowed.get(allowKey(target));
    if (!entry) {
      const err = new Error('Path is not part of this scan result.');
      err.status = 403;
      // A code on every refusal, so a client or a log can tell them apart (#145).
      err.code = 'ENOTINSCAN';
      throw err;
    }
    return { scan, entry };
  }

  function sendError(res, err) {
    // details: structured facts the UI acts on, such as the command keys a
    // settings edit changed (#19). Never a file body.
    res.status(err.status || 500).json({ message: err.message, code: err.code || null, details: err.details || null });
  }

  app.post('/api/write', async (req, res) => {
    const { scanId, path: target, content, expectedMtime, acknowledgeExecutable } = req.body || {};
    if (!isText(scanId) || !isText(target)) return res.status(400).json({ message: 'scanId and path must be strings', code: 'EBADREQUEST' });
    if (typeof content !== 'string') {
      return res.status(400).json({ message: 'content must be a string', code: 'EBADREQUEST' });
    }
    try {
      const { scan, entry } = requireEntry(String(scanId || ''), String(target || ''));
      const result = await editFile({
        entry,
        content,
        lineage: scan.lineage,
        expectedMtime: expectedMtime || null,
        // Only a real true acknowledges: "false", [] and {} are truthy (#102).
        acknowledgeExecutable: acknowledgeExecutable === true,
      });
      return res.json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  // #15: a new file from a template, at a place the scan offered. The request
  // names the option and, for a folder, a name; the server builds the path.
  app.post('/api/create', async (req, res) => {
    const { scanId, createId, name, ext, acknowledgeExecutable } = req.body || {};
    // Strings only: String(['x']) is 'x', so an array would pass as an id (#102).
    if (!isText(scanId) || !isText(createId)) return res.status(400).json({ message: 'scanId and createId must be strings', code: 'EBADREQUEST' });
    const scan = scans.get(scanId);
    if (!scan) return res.status(404).json({ message: 'Unknown or expired scan. Re-scan first.', code: 'ESCANGONE' });
    const option = scan.creatable.find((o) => o.id === String(createId || ''));
    if (!option) {
      return res.status(403).json({
        message: 'This scan does not offer that. Re-scan and choose from its list.',
        code: 'ENOTCREATABLE',
      });
    }
    try {
      return res.json(
        await createFile({
          option,
          name: typeof name === 'string' ? name : '',
          ext: typeof ext === 'string' ? ext : '',
          acknowledgeExecutable: acknowledgeExecutable === true,
        })
      );
    } catch (err) {
      return sendError(res, err);
    }
  });

  // #15: deletes a scanned file, after a snapshot that holds it.
  app.post('/api/delete', async (req, res) => {
    const { scanId, path: target, expectedMtime } = req.body || {};
    if (!isText(scanId) || !isText(target)) return res.status(400).json({ message: 'scanId and path must be strings', code: 'EBADREQUEST' });
    try {
      const { scan, entry } = requireEntry(scanId, target);
      return res.json(await deleteFile({ entry, lineage: scan.lineage, expectedMtime: expectedMtime || null }));
    } catch (err) {
      return sendError(res, err);
    }
  });

  app.post('/api/snapshot', async (req, res) => {
    const scan = scans.get(String(req.body?.scanId || ''));
    if (!scan) return res.status(404).json({ message: 'Unknown or expired scan. Re-scan first.', code: 'ESCANGONE' });
    try {
      const manifest = await createSnapshot(scan.lineage, {
        label: String(req.body?.label || '').slice(0, 200),
      });
      return res.json(manifest);
    } catch (err) {
      return sendError(res, err);
    }
  });

  app.get('/api/snapshots', async (req, res) => {
    try {
      return res.json({ root: snapshotRoot(), retentionDays: RETENTION_DAYS, snapshots: await listSnapshots() });
    } catch (err) {
      return sendError(res, err);
    }
  });

  app.get('/api/snapshot/:id', async (req, res) => {
    try {
      return res.json(await readManifest(req.params.id));
    } catch (err) {
      return sendError(res, err);
    }
  });

  // With a scanId, each row also says whether a restore under that scan would
  // put it back, and why not, so the page can disable a row before the click
  // rather than report it after (#96, #97). The restore route decides again.
  app.get('/api/snapshot/:id/compare', async (req, res) => {
    try {
      const result = await compareSnapshot(req.params.id);
      const scan = scans.get(String(req.query.scanId || ''));
      if (scan) {
        for (const row of result.rows) {
          const inScan = scan.allowed.has(allowKey(row.absPath));
          if (row.readOnly) {
            row.restorable = false;
            row.notRestorable = row.readOnly;
          } else if (!inScan && !(row.status === 'missing' && restorableWhenAbsent(scan.lineage, row.absPath))) {
            row.restorable = false;
            row.notRestorable = NOT_RESTORABLE;
          } else if (row.status !== 'missing' && row.currentSize > MAX_FILE_BYTES) {
            row.restorable = false;
            row.notRestorable = 'The file on disk is over the 2 MB snapshot cap, so no snapshot can hold it and replacing it would have no way back.';
          } else row.restorable = true;
        }
      }
      return res.json(result);
    } catch (err) {
      return sendError(res, err);
    }
  });

  app.get('/api/snapshot/:id/file', async (req, res) => {
    try {
      // A string, never ?path[]=x, which String() would flatten into one (#110).
      if (!isText(req.query.path)) return res.status(400).json({ message: 'path must be a string', code: 'EBADREQUEST' });
      return res.json(await readSnapshotFile(req.params.id, req.query.path));
    } catch (err) {
      return sendError(res, err);
    }
  });

  app.post('/api/restore', async (req, res) => {
    const { scanId, id, paths } = req.body || {};
    // Strings only, as for create, write and delete (#102, #110).
    if (!isText(id) || !Array.isArray(paths) || paths.length === 0 || !paths.every(isText)) {
      return res.status(400).json({ message: 'id must be a string, and paths a non-empty array of strings', code: 'EBADREQUEST' });
    }
    const scan = scans.get(String(scanId || ''));
    if (!scan) return res.status(404).json({ message: 'Unknown or expired scan. Re-scan first.', code: 'ESCANGONE' });
    try {
      // Restore targets must be in the current scan. Without this, a stale
      // snapshot could write to a path the current scan never validated. The
      // one exception is a file gone from disk (#92), which no later scan can
      // find: it may come back inside a level's config folders, and is then
      // created rather than written over.
      //
      // A path this scan cannot take is reported with the other failures
      // rather than refusing the batch, so one such row no longer stops the
      // rest being restored (#97). Only a batch with nothing restorable is
      // refused outright.
      // The fence lives in writefile.js, so the CLI gets it too (#105).
      return res.json(await restoreSnapshotFiles({ id, paths, lineage: scan.lineage }));
    } catch (err) {
      return sendError(res, err);
    }
  });

  // Session history and live sessions. Registered here, after the /api guards,
  // so every one of them is behind the Host, origin and token checks.
  registerSessionRoutes(app, { projectFor: (scanId) => scans.get(scanId)?.lineage.projectDir || null });

  const getScan = (id) => {
    const scan = typeof id === 'string' ? scans.get(id) : null;
    if (!scan?.lineage.projectDir) {
      throw Object.assign(new Error('Scan the working directory first.'), { status: 404, code: 'ESCANGONE' });
    }
    return scan.lineage;
  };
  app.get('/api/codex/config', async (req, res) => {
    try {
      const lineage = req.query.scanId ? getScan(req.query.scanId) : null;
      res.json(await codexConfig(lineage?.projectDir || null, lineage?.gitRoot?.checkoutDir || lineage?.gitRoot?.dir || null));
    } catch (err) {
      sendError(res, err);
    }
  });
  app.get('/api/codex/sessions', async (req, res) => {
    try {
      const dir = req.query.scanId ? getScan(req.query.scanId).projectDir : null;
      const cursor = typeof req.query.cursor === 'string' ? req.query.cursor.slice(0, 2048) : null;
      res.json(await codexThreads(dir, cursor));
    } catch (err) {
      sendError(res, err);
    }
  });
  app.get('/api/claude/user-config', async (req, res) => {
    try {
      const levels = await resolveUserSettings();
      if (!req.query.file) return res.json(levels);
      const file = levels.flatMap((level) => level.entries).find((entry) =>
        entry.type === 'file' && entry.category !== 'home-config' && entry.absPath === req.query.file);
      if (!file || isSecret(file.absPath)) return res.status(404).json({ message: 'Choose a file from User Settings.' });
      res.json(await readForDisplay(file.absPath));
    } catch (err) {
      sendError(res, err);
    }
  });

  /**
   * Why an embedded terminal's chat cannot be continued in Windows Terminal,
   * or null (#205). Asked before the terminal is ended, so that nothing is
   * ended for a hand-off that could not happen.
   */
  const keepRefusal = async (t) => {
    if (!t.sessionId) return 'LayerCake does not know this chat\'s ID yet, so it cannot reopen it.';
    if (t.cwd.includes(';')) return 'Its folder name contains ";", which Windows Terminal treats as a command separator.';
    if (t.tool !== 'claude') return null;
    try {
      await resumableSession(t.sessionId, t.cwd, { ownTerminal: true });
      return null;
    } catch (err) {
      // No transcript yet: Claude Code writes one with the first prompt.
      if (err.status === 404) return 'Nothing has been said in this session yet, so there is no chat to continue.';
      return err.message;
    }
  };

  /**
   * Moves an embedded session to Windows Terminal (#205). A running console
   * program cannot change consoles, so this ends the embedded process and
   * starts the tool's own resume of the same chat, in the terminal's own
   * folder. The resume guards run again after the end, unchanged: they are
   * what stops two processes writing one transcript.
   */
  const handOff = async (id, { report = true } = {}) => {
    const t = findTerminal(id);
    if (!t?.running) throw Object.assign(new Error('This terminal has closed.'), { status: 409, code: 'ETERMINALCLOSED' });
    const refusal = await keepRefusal(t);
    if (refusal) throw Object.assign(new Error(`Not moved: ${refusal}`), { status: 409, code: 'ECANNOTKEEP' });
    if (!(await endTerminal(id, HANDOFF_EXIT_MS))) {
      throw Object.assign(new Error('Not moved: the embedded session did not end in time, so it was left alone.'), { status: 504, code: 'ENOEXIT' });
    }
    try {
      if (t.tool === 'claude') {
        const sessionId = await resumableSession(t.sessionId, t.cwd);
        // A session kept as LayerCake closes is started without its reporting
        // settings (owner decision 2026-11-10): with them, every event would
        // print a hook error in its terminal until LayerCake runs again.
        return await launchClaude({ dir: t.cwd, port: report ? ingest.port : null, resume: sessionId });
      }
      const saved = await codexResume(t.sessionId, t.cwd);
      return await launchExternal({ ...await prepareCodex({ dir: t.cwd, resume: saved.sessionId }), dir: t.cwd, tool: 'codex' });
    } catch (err) {
      throw Object.assign(new Error(`The embedded session was ended, but it could not be reopened in Windows Terminal: ${err.message} Resume it from the history list.`),
        { status: err.status || 500, code: 'EHANDOFF' });
    }
  };
  app.post('/api/terminals/:id/handoff', async (req, res) => {
    try {
      res.json(await handOff(req.params.id));
    } catch (err) {
      res.status(err.status || 500).json({ message: err.message, code: err.code || null });
    }
  });

  /**
   * Closing with sessions running (#205). The single executable outlives its
   * window, so after the last window closes it can still ask which embedded
   * sessions to keep: it opens a small window on the chooser, which reads
   * GET /api/close and answers with POST /api/close. `closing` is what the
   * executable drives; from source (`npm start`) the server does not stop
   * when a window closes, so nothing here is used.
   *
   * One decision at a time. A chooser closed without an answer is no decision,
   * and the caller then falls back to the keep marks.
   */
  let decide = null;
  const closeSessions = async () => Promise.all(listTerminals().filter((t) => t.running).map(async (t) => ({
    id: t.id, tool: t.tool, name: t.name, sessionId: t.sessionId, cwd: t.cwd, branch: t.branch, color: t.color, keep: Boolean(t.keep),
    refusal: await keepRefusal(t).catch((err) => err.message),
  })));
  app.locals.closing = {
    running: () => listTerminals().filter((t) => t.running),
    /** False once the user ticked "Don't ask again": the marks alone then decide. */
    asks: async () => (await readPrefs().catch(() => ({}))).askOnClose !== false,
    /** Starts a decision; resolves with { keep: [ids] }, { cancel: true }, or never (see `end`). */
    begin: () => new Promise((resolve) => { decide = resolve; }),
    end: () => { decide = null; },
    /**
     * Moves each of these sessions to Windows Terminal, one at a time, without
     * reporting. Never throws: a session that cannot be moved is left to end
     * with the rest, and the outcome says which.
     */
    handOff: async (ids) => {
      const out = [];
      for (const id of ids) {
        try {
          out.push({ id, ok: true, result: await handOff(id, { report: false }) });
        } catch (err) {
          out.push({ id, ok: false, message: err.message });
        }
      }
      return out;
    },
  };
  app.get('/api/close', async (_req, res) => {
    try {
      const states = await terminalStates(listTerminals(), { codexActivity }).catch(() => ({}));
      res.json({ pending: Boolean(decide), sessions: (await closeSessions()).map((s) => ({ ...s, activity: states[s.id] || null })) });
    } catch (err) {
      sendError(res, err);
    }
  });
  app.post('/api/close', async (req, res) => {
    try {
      const { keep, cancel, dontAsk } = req.body || {};
      if (!cancel && !(Array.isArray(keep) && keep.length <= 64 && keep.every((id) => typeof id === 'string' && id.length <= 64))) {
        return res.status(400).json({ message: 'Say which sessions to keep.', code: 'EBADKEEP' });
      }
      if (!decide) return res.status(409).json({ message: 'LayerCake is not closing.', code: 'ENOTCLOSING' });
      if (dontAsk === true && !cancel) await updatePrefs({ askOnClose: false });
      const answer = decide;
      decide = null;
      answer(cancel ? { cancel: true } : { keep });
      res.status(204).end();
    } catch (err) {
      sendError(res, err);
    }
  });

  registerTerminalRoutes(app, async (body) => {
    const { scanId, tool, resume, report, external, screen } = body || {};
    if ((tool !== 'claude' && tool !== 'codex') || (resume != null && (typeof resume !== 'string' || !resume))) {
      throw Object.assign(new Error('Choose Claude Code or Codex and a valid saved session.'), { status: 400, code: 'EBADREQUEST' });
    }
    const dir = getScan(scanId).projectDir;
    if (external && tool === 'claude') {
      const sessionId = resume ? await resumableSession(resume, dir) : null;
      return launchClaude({ dir, port: ingest.port, resume: sessionId, screen });
    }
    if (external) {
      const saved = resume ? await codexResume(resume, dir) : null;
      return launchExternal({ ...await prepareCodex({ dir, resume: saved?.sessionId }), dir, screen, tool });
    }
    let providerSource = null;
    return startTerminal({
      tool, cwd: dir, resume: resume?.toLowerCase(),
      prepare: async () => {
        if (tool === 'claude') {
          const id = resume ? await resumableSession(resume, dir) : null;
          return prepareClaude({ dir, port: ingest.port, resume: id });
        }
        const saved = resume ? await codexResume(resume, dir) : null;
        if (saved) providerSource = { providerName: saved.providerName, prompt: saved.preview };
        return prepareCodex({ dir, port: ingest.port, resume: saved?.sessionId, report: report === true });
      },
    }).then((terminal) => {
      if (providerSource) setProviderSource(tool, terminal.sessionId, providerSource);
      return terminal;
    });
  }, { states: (list) => terminalStates(list, { codexActivity }), stateRules: TERMINAL_STATES, nameTerminals });

  // The Castle view (#159, #160), behind the same guards. Its project comes from
  // the scan store, never the request, as for /api/launch below.
  registerCastleRoutes(app, { projectFor: (scanId) => scans.get(scanId)?.lineage.projectDir || null });

  // "Start Claude here", and "Resume in Claude" with `resume` (#204). The
  // directory comes from the scan store, never from the request body, the same
  // way a write takes its target from the scan; a session to resume must be one
  // discovery found, in the folder Claude Code keeps for that directory, and
  // not running (resumableSession).
  app.post('/api/launch', async (req, res) => {
    const scan = scans.get(String(req.body?.scanId || ''));
    if (!scan) return res.status(404).json({ message: 'Unknown or expired scan. Re-scan first.', code: 'ESCANGONE' });
    try {
      const screen = req.body?.screen && typeof req.body.screen === 'object' ? req.body.screen : null;
      // Reports go to the reporting listener's fixed port, not this page's
      // port, which changes every run (#200): a session must still reach the
      // next run, and must never post to a port nobody now holds for it.
      if (!ingest.port) {
        return res.status(409).json({
          message: `Start Claude here is unavailable: LayerCake could not listen for its sessions' reports on port ${INGEST_PORT ?? process.env.LAYERCAKE_INGEST_PORT} (${ingest.error}). Another program, or LayerCake running for another person signed in to this computer, may hold it. Set LAYERCAKE_INGEST_PORT to a free port and restart LayerCake.`,
          code: 'ENOINGEST',
        });
      }
      const want = req.body?.resume;
      if (want !== undefined && want !== null && typeof want !== 'string') {
        return res.status(400).json({ message: 'resume must be a session id', code: 'EBADREQUEST' });
      }
      const resume = want ? await resumableSession(want, scan.lineage.projectDir) : null;
      return res.json(await launchClaude({ dir: scan.lineage.projectDir, port: ingest.port, screen, resume }));
    } catch (err) {
      return sendError(res, err);
    }
  });

  app.post('/api/session/:id/attach', async (req, res) => {
    const scan = scans.get(String(req.body?.scanId || ''));
    if (!scan) return res.status(404).json({ message: 'Unknown or expired scan. Re-scan first.', code: 'ESCANGONE' });
    try {
      const sessionId = await attachableSession(req.params.id, scan.lineage.projectDir);
      res.json(await attachClaude({ dir: scan.lineage.projectDir, sessionId }));
    } catch (err) { sendError(res, err); }
  });

  app.get('/api/launches', (req, res) => res.json({ launches: listLaunches() }));

  // Status line and hook posts from sessions LayerCake launched are answered
  // by the reporting listener (createIngestApp below, #200), not here.

  // An /api path no route above answered is a 404, in JSON. Without this the
  // HTML fallback below answered it with the app page and a 200, so a removed
  // route (/api/validate, #67) still looked like it existed.
  app.use('/api', (req, res) => res.status(404).json({ message: 'No such API route.', code: 'ENOROUTE' }));

  // Assets are served normally; the page holds no secret. Not index.html under
  // its own name: the page is served at / only (#199).
  app.use((req, res, next) => (req.path.toLowerCase() === '/index.html' ? res.status(404).type('text').send('Not found.') : next()));
  app.use(staticFiles.middleware);

  // The page at / only. It has no routes of its own, and answering every path
  // with it is what let a planted service worker's update check pass (#190).
  app.get('/', async (req, res) => {
    try {
      const html = await staticFiles.readIndexHtml();
      // The origin's cache is cleared before the page's own files load (#198):
      // a stranger who once answered on this address could have left a script
      // there under the bundle's name (it is predictable from the source), and
      // the page would run it. A new port every run makes that a new origin;
      // this covers a fixed PORT too.
      res.type('html').set('Cache-Control', 'no-store').set('Clear-Site-Data', '"cache"').send(html);
    } catch {
      res
        .status(503)
        .type('text')
        .send('Client bundle missing. Run "npm run build" (or use "npm start", which builds first).');
    }
  });
  app.use((req, res) => res.status(404).type('text').send('Not found.'));

  // Errors Express raises itself, before any route ran: a malformed or
  // oversized JSON body, mostly. Its default handler answers with an HTML page
  // and the stack (NODE_ENV is unset), to anyone, ahead of the token check
  // (#196). A hook post is still answered with an empty 204, as every hook post
  // is (ingest.js); anything else with a short JSON message and no stack.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) return res.end();
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
    return res.status(status).json({
      message: status === 413 ? 'The request body is too large.' : status < 500 ? 'The request body could not be read.' : 'The request failed.',
      code: status === 413 ? 'ETOOLARGE' : status < 500 ? 'EBADBODY' : 'EREQUEST',
    });
  });

  return app;
}

/**
 * The reporting listener's port (#200): fixed, so a session launched by one run
 * still reports to the next, whose page is on a new port (#198). 5177, not the
 * dev server's 5178. LAYERCAKE_INGEST_PORT moves it; 0 lets Windows pick, for
 * test servers beside a running LayerCake. A value that is not a port is
 * refused (Start Claude here off, saying so), never quietly read as 5177: a
 * test that meant to keep off the user's port must not land on it.
 */
const INGEST_SETTING = process.env.LAYERCAKE_INGEST_PORT;
export const INGEST_PORT =
  INGEST_SETTING === undefined || INGEST_SETTING === ''
    ? 5177
    : /^\d{1,5}$/.test(INGEST_SETTING) && Number(INGEST_SETTING) < 65536
      ? Number(INGEST_SETTING)
      : null;

/**
 * Status line and hook posts from sessions LayerCake launched, on a listener of
 * their own (#200). Not /api: the callers are Claude Code processes, not our
 * page, so they carry a per-launch secret instead of the page key (ingest.js).
 * The Host guard first, as everywhere; nothing else is served here. Made once
 * per process: making it restores the launch records from disk.
 */
export function createIngestApp() {
  const app = express();
  app.use(hostGuard());
  // Handed to the route, which runs it only after the launch's secret matches
  // (#229), so a caller without one never has its body parsed.
  registerIngestRoutes(app, express.json({ limit: '8mb' }));
  app.use((req, res) => res.status(404).end());
  // A malformed or oversized body is still answered as every hook post is:
  // an empty 204 (#196), so a reporting failure never becomes output.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => (res.headersSent ? res.end() : res.status(204).end()));
  return app;
}

/**
 * Starts the reporting listener: { server, port, app } once it listens, or
 * { port: null, error, app } when it cannot (the port held by something else,
 * most likely), which disables Start Claude here and nothing else. `app` is
 * kept so a retry binds the same one rather than restoring the launch records
 * again.
 */
export async function listenIngest(port = INGEST_PORT, app = null) {
  const ingestApp = app || createIngestApp();
  if (port === null) {
    return { server: null, port: null, app: ingestApp, error: `LAYERCAKE_INGEST_PORT is not a port: ${INGEST_SETTING}` };
  }
  try {
    const server = await listen(ingestApp, port);
    return { server, port: server.address().port, app: ingestApp, error: null };
  } catch (err) {
    return { server: null, port: null, app: ingestApp, error: err.code || err.message };
  }
}

/**
 * Keeps trying to bind the reporting port while it is held, every 2 s, and
 * fills in `state` (the object createApp reads on each launch) once it binds.
 * An exe taking over from one whose page has closed but whose process is still
 * draining (up to 30 s) finds the port still held; a second LayerCake beside a
 * first gets it when the first exits. Each try binds the app already made, so
 * it costs one failed bind. Unref'd, so it never keeps a process alive. A
 * setting that is not a port is not retried.
 */
export function retryIngest(state, port = INGEST_PORT, everyMs = 2000) {
  if (state.port || port === null) return;
  const timer = setInterval(async () => {
    const next = await listenIngest(port, state.app);
    if (!next.port) return;
    clearInterval(timer);
    Object.assign(state, next);
  }, everyMs);
  timer.unref();
}

/**
 * Listens on 127.0.0.1 and settles once the socket is bound or has failed.
 * Callers decide what a failure means: a terminal prints guidance, the single
 * executable has no terminal and shows a window instead.
 */
export function listen(app, port) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, HOST);
    server.once('listening', () => { app.locals.toolUpdates?.start(); app.locals.naming?.start(); resolve(server); });
    server.once('close', () => { void app.locals.toolUpdates?.stop(); void app.locals.naming?.stop(); });
    server.once('error', reject);
  });
}

/**
 * The client bundle from a directory on disk: public/, as built by Vite.
 * index:false so a request for "/" falls through to the token injector.
 */
export function diskStatic(dir) {
  return {
    middleware: express.static(dir, { index: false }),
    readIndexHtml: () => fs.readFile(path.join(dir, 'index.html'), 'utf8'),
  };
}

/**
 * The client bundle from memory, for the single executable, which carries it
 * as embedded assets rather than as files.
 *
 * `files` maps a URL path without its leading slash ("assets/index-abc.js") to
 * a Buffer. It is an exact-match lookup with no filesystem behind it, so there
 * is no path to traverse. index.html is refused here, not served raw, so it
 * can only ever leave through the token injector.
 */
export function memoryStatic(files) {
  return {
    middleware(req, res, next) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      const key = req.path.slice(1);
      if (key === 'index.html' || !files.has(key)) return next();
      return res.type(path.extname(key)).send(files.get(key));
    },
    async readIndexHtml() {
      const html = files.get('index.html');
      if (!html) throw new Error('index.html is not embedded');
      return html.toString('utf8');
    },
  };
}
