import React, { useCallback, useEffect, useRef, useState } from 'react';

import { createFile, deleteFile, getManifest, getScanStatus, getSession, listSessions, readFile, scan, terminalAction } from './api.js';
import useWatch from './useWatch.js';
import { pathKey } from './sessionFormat.js';
import { projectKey, projectName } from './projects.js';

/**
 * A snapshot id (its UTC creation time, 2026-09-28T00-32-29-981Z) as local
 * time, the way the snapshot list shows it; the id itself if it is not one.
 */
function snapshotTime(id) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/.exec(String(id));
  if (!m) return String(id);
  const t = new Date(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`);
  return Number.isNaN(t.getTime()) ? String(id) : t.toLocaleString();
}

/**
 * A file read, plus what its scan entry says about it. The category comes from
 * the entry, not the read: the editor needs it to know whether this is
 * executable content, and the server makes the same distinction from the same
 * source. The note (why a file is not read, or the link it is reached through,
 * #144) and why it is read only (#126) are said where the file is opened.
 */
function withEntry(result, entry) {
  return { ...result, category: entry?.category, note: entry?.note || null, readOnly: entry?.readOnly || null };
}
import LineageTree from './components/LineageTree.jsx';
import FileViewer from './components/FileViewer.jsx';
import FlattenView from './components/FlattenView.jsx';
import FileEditor from './components/FileEditor.jsx';
import SnapshotPanel from './components/SnapshotPanel.jsx';
import ToolSettings, { ToolSelector } from './components/ToolSettings.jsx';
import SessionTabs from './components/SessionTabs.jsx';
import SessionsView from './components/SessionsView.jsx';
import CastleView from './components/CastleView.jsx';
import WatchBanner from './components/WatchBanner.jsx';

/**
 * Which memory files the project's current session actually loaded, for the
 * Explorer overlay. "Current" is a running session whose working directory is
 * the scanned one, else the most recent session there. Null when there is none.
 */
async function loadOverlay(projectDir) {
  const list = await listSessions(projectDir);
  const here = list.sessions.filter((s) => pathKey(s.cwd) === pathKey(projectDir));
  const current = here.find((s) => s.live) || here[0];
  if (!current) return null;
  const detail = await getSession(current.sessionId);
  const byKey = new Map();
  for (const i of detail.instructions) {
    const k = pathKey(i.path);
    if (!byKey.has(k)) byKey.set(k, i.reason);
  }
  return {
    sessionId: current.sessionId,
    title: current.title,
    live: current.live,
    version: detail.version,
    // No record is not the same as "nothing loaded": Claude Code writes the
    // instruction record only from about 2.1.265, and 28 of 44 real sessions
    // predate it. Badges appear only when the session recorded its loads.
    recorded: detail.instructions.length > 0,
    byKey,
    instructions: detail.instructions,
  };
}

// Mounted workspaces keep navigation local. App owns terminal processes and
// persists only lightweight navigation through the validated preferences API.
export default function ProjectWorkspace({ project, color, active, terminals, terminalRules, updateTerminal,
  register, onNavigate, onOpenTerminal, terminalRequest, onResumeProject, onConfigChanged, configRevision, onLaunchState }) {
  const dir = project.dir;
  const initial = useRef(project.navigation || {}).current;
  const [lineage, setLineage] = useState(project.initialScan || null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState(null);
  const [lastTerminal, setLastTerminal] = useState(initial.lastTerminal || null);
  const [terminalFocusRequest, setTerminalFocusRequest] = useState(0);
  const [mode, setMode] = useState(initial.mode || 'explorer');
  const [settingsTool, setSettingsTool] = useState(initial.tool || 'claude');
  const [sessionNavigation, setSessionNavigation] = useState(initial.sessions || {});
  const [codexNavigation, setCodexNavigation] = useState({});
  const [selected, setSelected] = useState(initial.selectedFile || null);
  const [file, setFile] = useState(null);
  const [fileLoading, setFileLoading] = useState(false);
  const [editing, setEditing] = useState(false);
  // Lifted out of FileEditor so the watch banner can warn before a re-scan
  // discards a draft. The editor still owns the text.
  const [editorDirty, setEditorDirty] = useState(false);
  // The write policy is served, never assumed, so the UI and the guards cannot
  // disagree about what is editable.
  const [policy, setPolicy] = useState(null);
  const [overlay, setOverlay] = useState(null);
  // The outcome of a create or delete, kept on screen after the rescan that
  // follows it (which clears the selection), with the undo snapshot id.
  const [flash, setFlash] = useState(null);
  const [stale, setStale] = useState(null);
  const [scanAt, setScanAt] = useState(project.initialScan ? new Date().toISOString() : null);
  const handledTerminalRequest = useRef(null);
  const wasActive = useRef(false);
  const restoreSelection = useRef(Boolean(initial.selectedFile));
  const scanSequence = useRef(0);
  const fileSequence = useRef(0);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; scanSequence.current += 1; fileSequence.current += 1; }; }, []);

  // Live filesystem events for the current scan. Reports only: re-scanning is
  // the user's call, because it replaces the lineage under whatever is open.
  const {
    changes: watchChanges,
    ready: watchReady,
    error: watchError,
    clear: clearWatch,
    suppress: suppressWatch,
    notify,
    notifyError,
    notifySupported,
    enableNotifications,
    disableNotifications,
    mute: watchMute,
  } = useWatch(lineage?.scanId, lineage?.platform, active, (paths) => onConfigChanged(project.id, paths));

  useEffect(() => {
    getManifest()
      .then((m) => setPolicy(m.write))
      .catch(() => setPolicy(null));
  }, []);

  const runScan = useCallback(
    async (target, preserveSelection = false) => {
      const value = (target ?? dir).trim();
      if (!value) return;
      setScanning(true);
      setScanError(null);
      const sequence = ++scanSequence.current;
      restoreSelection.current = preserveSelection;
      fileSequence.current += 1;
      if (!preserveSelection) { setFile(null); setSelected(null); }
      try {
        const result = await scan(value);
        if (!mounted.current || sequence !== scanSequence.current) return null;
        setLineage(result);
        setScanAt(new Date().toISOString());
        setStale(null);
        return result;
      } catch (err) {
        if (!mounted.current || sequence !== scanSequence.current) return null;
        setScanError(err.message);
        return null;
      } finally {
        if (mounted.current && sequence === scanSequence.current) setScanning(false);
      }
    },
    [dir]
  );

  // The overlay is a convenience on the Explorer, so a failure to read sessions
  // simply leaves it off rather than raising an error over the lineage.
  useEffect(() => {
    let alive = true;
    setOverlay(null);
    if (!lineage?.projectDir) return undefined;
    loadOverlay(lineage.projectDir)
      .then((o) => alive && setOverlay(o))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [lineage]);

  // Unvisited restored projects do no filesystem work. Re-entering a project
  // checks its temporary allowlist without replacing a usable scan or draft.
  useEffect(() => {
    if (!active) { if (lineage) setStale((value) => value || 'Configuration monitoring was paused while this project was in the background.'); return undefined; }
    let alive = true;
    if (!lineage) { runScan(dir, true); return () => { alive = false; }; }
    getScanStatus(lineage.scanId).catch((err) => {
      if (!alive) return;
      if (err.code === 'ESCANGONE') {
        if (editing && editorDirty) setStale('This scan expired. Rescan before saving; your draft is still open.');
        else runScan(dir, true);
      } else setStale(`Could not check this scan: ${err.message}`);
    });
    return () => { alive = false; };
  }, [active, lineage?.scanId, dir, runScan]);

  useEffect(() => {
    if (configRevision) setStale('Configuration changed in another workspace. Rescan to refresh this project.');
  }, [configRevision]);

  useEffect(() => {
    const expired = (event) => {
      if (event.detail === lineage?.scanId) setStale('This scan expired. Rescan to refresh this project.');
    };
    window.addEventListener('layercake-scan-expired', expired);
    return () => window.removeEventListener('layercake-scan-expired', expired);
  }, [lineage?.scanId]);

  // Leaving the editor unmounts it, and the draft lives only there, so every
  // way out asks first while there are unsaved changes: another view, another
  // file, another scan (#52). The watch banner's Rescan asks in its own bar.
  // Asking was chosen over keeping the draft for later: a kept draft would have
  // to be matched back to its file after a rescan or a save elsewhere, which is
  // the same stale-draft risk the editor's reset exists to prevent.
  const leaveEditorOk = useCallback(
    () =>
      !(editing && editorDirty) ||
      window.confirm(
        `You have unsaved changes to ${file?.path}.\n\nOK discards them and leaves the editor. Cancel keeps editing.`
      ),
    [editing, editorDirty, file]
  );

  // Closing the window, or reloading it, with unsaved editor changes asks
  // first, through the browser's own prompt (#71; owner decision 11). Only
  // while the draft is dirty: the exe's window then stays open, and the exe
  // running, until the prompt is answered, which no one should meet for nothing.
  useEffect(() => {
    if (!(editing && editorDirty)) return undefined;
    const ask = (e) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [editing, editorDirty]);

  const switchMode = (next) => {
    if (next !== mode && leaveEditorOk()) {
      setEditing(false);
      setMode(next);
    }
  };

  const selectTerminal = useCallback((id) => {
    setLastTerminal(id);
  }, []);

  const openTerminal = (id) => {
    if (id && !terminals?.some((t) => t.id === id && projectKey(t.cwd) === project.id)) return onOpenTerminal(id);
    if (!leaveEditorOk()) return;
    setEditing(false);
    selectTerminal(id);
    if (id) setTerminalFocusRequest((value) => value + 1);
    setMode('sessions');
  };

  // The History tab: the Sessions view with no terminal in front of it.
  const openHistory = () => openTerminal(null);

  // The Keep mark (#205): which sessions move to Windows Terminal as LayerCake closes.
  const keepTerminal = (id, keep) => {
    terminalAction(id, 'keep', { keep }).then(updateTerminal).catch(() => { /* the next poll shows what the server holds */ });
  };

  const switchSettingsTool = (tool) => {
    if (tool !== settingsTool && leaveEditorOk()) {
      setEditing(false);
      setSettingsTool(tool);
    }
  };

  // Takes the scan id rather than reading lineage, so a file can be opened in
  // a scan that has only just replaced the one this render closed over.
  const loadEntry = useCallback(async (scanId, entry, { edit = false } = {}) => {
    const sequence = ++fileSequence.current;
    setSelected(entry.absPath);
    setMode('explorer');
    setEditing(false);
    setFileLoading(true);
    try {
      const result = await readFile(scanId, entry.absPath);
      if (!mounted.current || sequence !== fileSequence.current) return;
      setFile(withEntry(result, entry));
      if (edit && !result.error) setEditing(true);
    } catch (err) {
      if (!mounted.current || sequence !== fileSequence.current) return;
      setFile({ path: entry.absPath, kind: 'text', error: { code: 'EREQ', message: err.message } });
    } finally {
      if (mounted.current && sequence === fileSequence.current) setFileLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!lineage || !selected || editing || !restoreSelection.current) return undefined;
    restoreSelection.current = false;
    const entry = lineage.levels.flatMap((level) => level.entries).find((item) => pathKey(item.absPath) === pathKey(selected));
    if (!entry) { setSelected(null); setFile(null); return undefined; }
    let alive = true;
    const sequence = ++fileSequence.current;
    setFileLoading(true);
    readFile(lineage.scanId, selected).then((result) => {
      if (alive && sequence === fileSequence.current) setFile(withEntry(result, entry));
    }).catch((err) => {
      if (alive && sequence === fileSequence.current) setFile({ path: selected, error: { message: err.message } });
    }).finally(() => { if (alive && sequence === fileSequence.current) setFileLoading(false); });
    return () => { alive = false; };
  }, [lineage?.scanId]);

  useEffect(() => {
    register(project.id, {
      leave: () => { if (!leaveEditorOk()) return false; setEditing(false); return true; },
      affected: (paths) => !lineage || paths.some((target) => lineage.levels.some((level) =>
        (level.dir && projectKey(target).startsWith(`${projectKey(level.dir)}${level.kind === 'directory' ? '/.claude' : ''}/`)) ||
        [...level.entries, ...level.absent].some((entry) => entry.absPath &&
          (projectKey(target) === projectKey(entry.absPath) ||
           (entry.dirExists || entry.type === 'directory' || entry.name?.endsWith('/')) && projectKey(target).startsWith(`${projectKey(entry.absPath)}/`))))),
    });
    return () => register(project.id, null);
  }, [project.id, register, leaveEditorOk, lineage, runScan, dir]);

  useEffect(() => {
    if (!active || !terminalRequest || handledTerminalRequest.current === terminalRequest) return;
    handledTerminalRequest.current = terminalRequest;
    setLastTerminal(terminalRequest.id);
    setTerminalFocusRequest((value) => value + 1);
    setMode('sessions');
  }, [active, terminalRequest]);

  useEffect(() => {
    onNavigate(project.id, { mode, tool: settingsTool, selectedFile: selected, lastTerminal, sessions: sessionNavigation });
  }, [project.id, mode, settingsTool, selected, lastTerminal, sessionNavigation, onNavigate]);

  const onSelect = useCallback(
    async (entry) => {
      if (!leaveEditorOk()) return;
      setFlash(null);
      await loadEntry(lineage.scanId, entry);
    },
    [lineage, leaveEditorOk, loadEntry]
  );

  // After a save the file on disk has a new mtime. Re-reading keeps the next
  // save's conflict check honest instead of comparing against a stale value.
  const reloadSelected = useCallback(async () => {
    if (!lineage || !selected) return;
    const sequence = ++fileSequence.current;
    const entry = lineage.levels
      .flatMap((l) => l.entries)
      .find((e) => e.absPath === selected);
    const result = await readFile(lineage.scanId, selected);
    if (mounted.current && sequence === fileSequence.current) setFile(withEntry(result, entry));
  }, [lineage, selected]);

  // LayerCake's own writes are filesystem changes like any other, so they would
  // announce themselves in the banner. Suppressing them keeps it a report of
  // what happened OUTSIDE this window, which is the only part the user cannot
  // already see on screen.
  const onFileSaved = useCallback(async () => {
    if (selected) suppressWatch([selected]);
    if (selected) onConfigChanged(project.id, [selected]);
    await reloadSelected();
  }, [selected, suppressWatch, reloadSelected]);

  const onRestored = useCallback(
    async (res) => {
      if (res?.restored?.length) suppressWatch(res.restored);
      if (res?.restored?.length) onConfigChanged(project.id, res.restored);
      // A "Deleted ... restore it from Snapshots" banner is done once that
      // file is back; it used to outlive the restore (#133).
      const back = new Set((res?.restored || []).map(pathKey));
      setFlash((f) => (f?.deleted && back.has(pathKey(f.deleted)) ? null : f));
      // A file that was gone from disk is back (#92), and the lineage does not
      // list it yet: rescan, so it can be opened again.
      const known = new Set((lineage?.levels || []).flatMap((l) => l.entries).map((e) => pathKey(e.absPath)));
      if ((res?.restored || []).some((p) => !known.has(pathKey(p)))) {
        clearWatch();
        await runScan(lineage.projectDir);
        return;
      }
      await reloadSelected();
    },
    [suppressWatch, reloadSelected, lineage, clearWatch, runScan]
  );

  // #15. Both rescan afterwards, because the scan result is the allowlist: a
  // new file cannot be opened, nor a deleted one forgotten, until it is redone.
  const onCreate = useCallback(
    async ({ option, name, ext, acknowledge }) => {
      if (!leaveEditorOk()) return false;
      const res = await createFile({
        scanId: lineage.scanId,
        createId: option.id,
        name,
        ext,
        acknowledgeExecutable: acknowledge,
      });
      suppressWatch([res.absPath]);
      onConfigChanged(project.id, [res.absPath]);
      clearWatch();
      const next = await runScan(lineage.projectDir);
      setFlash({ text: `Created ${res.absPath} from a template.`, sub: res.notice });
      const entry = next?.levels.flatMap((l) => l.entries).find((e) => pathKey(e.absPath) === pathKey(res.absPath));
      if (entry) await loadEntry(next.scanId, entry, { edit: true });
      return true;
    },
    [lineage, leaveEditorOk, suppressWatch, clearWatch, runScan, loadEntry]
  );

  const onDelete = useCallback(
    async (target) => {
      const res = await deleteFile({ scanId: lineage.scanId, path: target.path, expectedMtime: target.mtime || null });
      suppressWatch([res.absPath]);
      onConfigChanged(project.id, [res.absPath]);
      clearWatch();
      await runScan(lineage.projectDir);
      // Local time first, as the snapshot list shows it; the id, which is UTC,
      // stays for `layercake restore <id>` (#133). The banner remembers the
      // file, so restoring it clears the banner (onRestored).
      setFlash({
        text: `Deleted ${res.absPath}. The snapshot taken ${snapshotTime(res.undoSnapshotId)} (${res.undoSnapshotId}) holds it; restore it from Snapshots.`,
        sub: res.notice,
        deleted: res.absPath,
      });
    },
    [lineage, suppressWatch, clearWatch, runScan]
  );

  const performRescan = useCallback(() => {
    setEditing(false);
    clearWatch();
    runScan(lineage?.projectDir || dir);
  }, [clearWatch, runScan, lineage, dir]);
  const rescanCurrent = useCallback(() => { if (leaveEditorOk()) performRescan(); }, [leaveEditorOk, performRescan]);

  const openTerminals = terminals?.filter((terminal) => terminal.running && projectKey(terminal.cwd) === project.id) || [];
  // The terminal in front in the Sessions view: the tab last chosen, while it
  // runs. With none, Sessions shows history.
  const activeTerminal = openTerminals.find((terminal) => terminal.id === lastTerminal) || null;
  useEffect(() => {
    const becameActive = active && !wasActive.current;
    wasActive.current = active;
    if (becameActive && mode === 'sessions' && activeTerminal) {
      setTerminalFocusRequest((value) => value + 1);
    }
  }, [active, mode, activeTerminal?.id]);
  const navigationKey = project.id;
  const rememberCodexNavigation = (update) => setCodexNavigation((previous) => ({
    ...previous, [navigationKey]: update(previous[navigationKey]),
  }));

  return (
    <section className="project-workspace" hidden={!active} aria-label={`Project ${dir}`} style={{ '--project': color }}>
      <header className="header">
        <div className="project-identity"><strong>{projectName(dir)}</strong><code>{lineage?.projectDir || dir}</code>
          {openTerminals.find((t) => t.branch)?.branch && <span className="chip">{openTerminals.find((t) => t.branch).branch}</span>}
        </div>
        <button className="btn btn-small" onClick={rescanCurrent} disabled={scanning}>{scanning ? 'Scanning…' : 'Rescan'}</button>
        <button className="btn btn-primary btn-small" onClick={() => { if (leaveEditorOk()) { setEditing(false); selectTerminal(null); setMode('sessions'); } }}>New session</button>

        <div className="modes">
          <button
            className={mode === 'explorer' ? 'active' : ''}
            onClick={() => switchMode('explorer')}
          >
            Explorer
          </button>
          <button
            className={mode === 'flat' ? 'active' : ''}
            onClick={() => switchMode('flat')}
            disabled={!lineage}
          >
            Flattened
          </button>
          <button
            className={mode === 'snapshots' ? 'active' : ''}
            onClick={() => switchMode('snapshots')}
            disabled={!lineage}
          >
            Snapshots
          </button>
          <button className={mode === 'sessions' ? 'active' : ''} onClick={() => switchMode('sessions')}>
            Sessions
          </button>
          <button className={mode === 'castle' ? 'active' : ''} onClick={() => switchMode('castle')} disabled={!lineage}>
            Castle
          </button>
        </div>

      </header>

      {stale && <div className="project-notice"><span>{stale} {scanAt && `Last scanned ${new Date(scanAt).toLocaleTimeString()}.`}</span>
        <button className="btn btn-small" onClick={rescanCurrent} disabled={scanning}>Refresh configuration</button>
        <button className="btn btn-small" onClick={() => setStale(null)}>Dismiss</button></div>}

      {openTerminals.length > 0 && (
        <SessionTabs terminals={openTerminals} rules={terminalRules}
          selectedId={mode === 'sessions' ? activeTerminal?.id || null : null}
          historySelected={mode === 'sessions' && !activeTerminal}
          onSelect={openTerminal} onHistory={openHistory} onKeep={keepTerminal} />
      )}

      {scanError && <div className="error-banner">{scanError}</div>}
      {flash && (
        <div className="flash-banner">
          <div>
            {flash.text}
            {flash.sub && <div className="notice-sub">{flash.sub}</div>}
          </div>
          <button className="btn btn-small" onClick={() => setFlash(null)}>
            Dismiss
          </button>
        </div>
      )}

      {lineage && active && (
        <WatchBanner
          changes={watchChanges}
          ready={watchReady}
          error={watchError}
          editorDirty={editing && editorDirty}
          onRescan={performRescan}
          onDismiss={clearWatch}
          notify={notify}
          notifyError={notifyError}
          notifySupported={notifySupported}
          onEnableNotifications={enableNotifications}
          onDisableNotifications={disableNotifications}
          mute={watchMute}
        />
      )}

      {['explorer', 'flat'].includes(mode) && <ToolSelector tool={settingsTool} onChange={switchSettingsTool} />}
      {mode === 'sessions' ? (
        <div className="panes single sessions-pane">
          <SessionsView projectDir={dir} active={active} navigation={sessionNavigation} onNavigate={setSessionNavigation}
            onLaunchState={(busy) => onLaunchState(project.id, busy)}
            scanId={lineage?.scanId || null} terminal={activeTerminal} terminalFocusRequest={terminalFocusRequest}
            onResumeProject={onResumeProject} onEnsureScan={async () => {
              if (lineage) { try { await getScanStatus(lineage.scanId); return lineage.scanId; } catch (err) { if (err.code !== 'ESCANGONE') throw err; } }
              if (!leaveEditorOk()) throw new Error('Finish editing before refreshing the project.');
              const result = await runScan(dir, true);
              if (!result) throw new Error('The project could not be scanned.');
              return result.scanId;
            }}
            onOpenTerminal={onOpenTerminal} onShowHistory={() => selectTerminal(null)} terminals={terminals} onTerminalUpdate={updateTerminal} />
        </div>
      ) : mode === 'castle' && lineage ? (
        // Keyed on the project, not the scan (#159): a rescan (the watch bar,
        // a create, a delete) gives a new scan id, and the castle reconnects
        // under it instead of starting over.
        <div className="panes single">
          <CastleView key={pathKey(lineage.projectDir)} scanId={active ? lineage.scanId : null} projectDir={lineage.projectDir}
            onOpenTerminal={onOpenTerminal} terminals={terminals} />
        </div>
      ) : mode === 'snapshots' && lineage ? (
        // Full width, as Sessions is (#143; owner decision 2026-09-28): the
        // tree is not used while comparing, and beside it every path wrapped
        // at 1000 px. Explorer brings it back.
        <div className="panes single">
          <div className="pane-right">
            <SnapshotPanel scanId={lineage.scanId} onRestored={onRestored} />
          </div>
        </div>
      ) : settingsTool === 'codex' ? (
        <div className="panes single">
          {lineage ? <ToolSettings key={lineage.scanId} tool="codex" scanId={lineage.scanId} projectDir={lineage.projectDir} explorer={mode === 'explorer'}
            navigation={codexNavigation[navigationKey]} onNavigate={rememberCodexNavigation} />
            : <div className="empty-state">{scanning ? 'Scanning this project…' : 'Choose Rescan to retry opening this project.'}</div>}
        </div>
      ) : (
      <div className="panes">
        <div className="pane-left">
          {lineage ? (
            <LineageTree
              lineage={lineage}
              selectedPath={selected}
              onSelect={onSelect}
              overlay={overlay}
              namePattern={policy?.create?.namePattern}
              onCreate={policy?.create ? onCreate : null}
            />
          ) : (
            <div className="empty-state">
              {scanning ? 'Scanning this project…' : 'Choose Rescan to retry opening this project.'}
            </div>
          )}
        </div>

        <div className="pane-right">
          {mode === 'flat' && lineage ? (
            <FlattenView scanId={lineage.scanId} />
          ) : editing && file && !file.error ? (
            <div className="editor-view">
              <div className="viewer-head">
                <div className="viewer-path">{file.path}</div>
                <div className="viewer-meta">
                  <span>editing</span>
                  <span>{file.category}</span>
                </div>
              </div>
              <div className="viewer-body">
                <FileEditor
                  file={file}
                  scanId={lineage.scanId}
                  onSaved={onFileSaved}
                  onDirtyChange={setEditorDirty}
                  onCancel={() => setEditing(false)}
                />
              </div>
            </div>
          ) : file || fileLoading ? (
            <FileViewer
              file={file}
              loading={fileLoading}
              editableCategories={policy?.editableCategories}
              onEdit={file && !file.error ? () => setEditing(true) : null}
              onDelete={onDelete}
            />
          ) : (
            <div className="empty-state">
              <p>
                Select a file on the left to read or edit it, switch to <strong>Flattened</strong>{' '}
                to see the whole chain concatenated in precedence order, or open{' '}
                <strong>Snapshots</strong> to back up and restore.
              </p>
              <p>
                Levels are numbered <code>00</code> (weakest, managed settings) downward to the
                project directory (strongest). Levels where nothing was found are still listed and
                grayed out, and each one can be expanded to show exactly which paths were probed and
                came back empty.
              </p>
              <p>
                Editing writes to the real file, so every save takes a snapshot first and lands
                atomically. Credential files are excluded from the scan entirely and can be neither
                opened nor written. Claude Code loads memory and settings at session start, so a
                session already running will not see a change until it restarts.
              </p>
            </div>
          )}
        </div>
      </div>
      )}
    </section>
  );
}
