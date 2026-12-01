import React, { useCallback, useEffect, useRef, useState } from 'react';

import { compareSnapshot, createSnapshot, getSnapshotFile, listSnapshots, readFile, restore } from '../api.js';
import DiffView from './DiffView.jsx';

const STATUS_LABEL = {
  same: 'unchanged',
  changed: 'differs from disk',
  missing: 'gone from disk',
  error: 'unreadable',
};

function when(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleString();
}

/**
 * Snapshot browser and selective restore.
 *
 * Restore is deliberately a two step flow: pick a snapshot, see a per-file
 * comparison against what is on disk right now, then choose which files to put
 * back. A one-click "restore everything" would be faster and much easier to
 * regret, since most files in a snapshot are usually identical to disk and
 * restoring them is pure noise.
 */
export default function SnapshotPanel({ scanId, onRestored }) {
  const [snapshots, setSnapshots] = useState([]);
  const [root, setRoot] = useState('');
  const [retentionDays, setRetentionDays] = useState(null);
  const [selected, setSelected] = useState(null);
  const [comparison, setComparison] = useState(null);
  const [checked, setChecked] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [outcome, setOutcome] = useState(null);
  const [label, setLabel] = useState('');
  const [diffPath, setDiffPath] = useState(null);
  const [diffResult, setDiffResult] = useState(null);
  const [diffError, setDiffError] = useState(null);
  const [diffBusy, setDiffBusy] = useState(false);
  const diffRequest = useRef(0);

  const refresh = useCallback(async () => {
    try {
      const res = await listSnapshots();
      setSnapshots(res.snapshots);
      setRoot(res.root);
      setRetentionDays(res.retentionDays ?? null);
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  async function take() {
    setBusy(true);
    setError(null);
    setOutcome(null);
    try {
      const m = await createSnapshot(scanId, label);
      setLabel('');
      setOutcome(
        `Captured ${m.counts.files} files as ${m.id}` +
          (m.counts.skipped ? `, skipped ${m.counts.skipped} oversized` : '') +
          (m.counts.errors ? `, ${m.counts.errors} unreadable` : '')
      );
      await refresh();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function open(id) {
    diffRequest.current += 1;
    setSelected(id);
    setComparison(null);
    setChecked(new Set());
    setDiffPath(null);
    setDiffResult(null);
    setDiffError(null);
    setDiffBusy(false);
    setOutcome(null);
    setError(null);
    setBusy(true);
    try {
      await compare(id);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  // A restore of a file gone from disk rescans (App's onRestored), which
  // brings a new scanId. Compare again against it, keeping what the restore
  // said: against the old scan, where the file was absent, its row read
  // "unchanged · cannot restore here" with the box disabled (#132).
  useEffect(() => {
    if (!selected) return;
    compare(selected).catch((err) => setError(err.message));
    // Only a new scan should trigger this; `selected` is read as it stands.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scanId]);

  /** Compares `id` against disk under the current scan and preselects what differs. */
  async function compare(id) {
    diffRequest.current += 1;
    setDiffPath(null);
    setDiffResult(null);
    setDiffError(null);
    setDiffBusy(false);
    const cmp = await compareSnapshot(id, scanId);
    setComparison(cmp);
    // Preselect only what actually differs and can be put back, a file gone
    // from disk included: the undo of a delete is that one row, and it used
    // to open as "Restore 0 selected" (#143). Restoring an identical file is
    // a write with no effect, and it would pad the confirmation with noise. A file Claude Code rewrites as it runs
    // (~/.claude.json, the plugin manifests) is never preselected: it always
    // differs, and rolling it back rolls back Claude Code's own state (#96,
    // #109). The server marks those rows, for this page and the CLI (#134).
    setChecked(
      new Set(
        cmp.rows
          .filter((r) => (r.status === 'changed' || r.status === 'missing') && r.restorable !== false && !r.rewrittenByClaudeCode)
          .map((r) => r.absPath)
      )
    );
  }

  async function showDiff(row) {
    if (diffPath === row.absPath) {
      diffRequest.current += 1;
      setDiffPath(null);
      setDiffResult(null);
      setDiffError(null);
      setDiffBusy(false);
      return;
    }
    const request = ++diffRequest.current;
    setDiffPath(row.absPath);
    setDiffResult(null);
    setDiffError(null);
    setDiffBusy(true);
    try {
      const saved = await getSnapshotFile(selected, row.absPath);
      const current = row.status === 'missing' ? null : await readFile(scanId, row.absPath);
      if (request !== diffRequest.current) return;
      if (current?.error) throw new Error(current.error.message);
      if (current?.truncated) throw new Error('The current file exceeds the 2 MB text preview limit.');
      const contents = [saved.content, current?.content].filter((text) => text != null);
      if (contents.some((text) => text.includes('\0') || text.includes('\ufffd'))) {
        throw new Error('This file is not valid plain UTF-8 text, so a line diff is unavailable.');
      }
      setDiffResult({
        path: row.absPath,
        before: saved.content,
        after: current?.content ?? '',
        capturedMtime: saved.entry.mtime,
        currentMtime: current?.mtime || null,
        snapshotAt: comparison?.manifest?.createdAt || null,
        missing: !current,
      });
    } catch (err) {
      if (request === diffRequest.current) setDiffError(err.message);
    } finally {
      if (request === diffRequest.current) setDiffBusy(false);
    }
  }

  function toggle(absPath) {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(absPath)) next.delete(absPath);
      else next.add(absPath);
      return next;
    });
  }

  async function put() {
    setBusy(true);
    setError(null);
    setOutcome(null);
    try {
      const res = await restore(scanId, selected, [...checked]);
      // The rows are refreshed FIRST: open() clears both notices, so setting
      // them before it meant the page never showed what a restore did, and
      // since #97 a refused row arrives here, in `failed` (#103).
      await open(selected);
      // A file this restore created was missing when the undo snapshot was
      // taken, and a restore never deletes, so undoing it leaves that file (#136).
      const created = res.created || [];
      setOutcome(
        `Restored ${res.restored.length} file${res.restored.length === 1 ? '' : 's'}. Undo snapshot: ${res.undoSnapshotId}` +
          (created.length
            ? `. ${created.length === res.restored.length ? (created.length === 1 ? 'It was' : 'All were') : `${created.length} of them were`} ` +
              `gone from disk and recreated: undoing this restore will not remove ${created.length === 1 ? 'it' : 'them'} (delete by hand to undo): ` +
              created.join(', ')
            : '') +
          (res.failed.length ? `. ${res.failed.length} not restored, listed below.` : '')
      );
      if (res.failed.length) {
        setError(res.failed.map((f) => `${f.absPath}: ${f.message}`).join('\n'));
      }
      onRestored?.(res);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  // Rows that differ first, in the snapshot's own order within each group: in
  // a full snapshot the two that differ used to sit among a hundred that do
  // not (#143).
  const rows = [...(comparison?.rows || [])].sort((a, b) => (a.status === 'same') - (b.status === 'same'));
  const differing = rows.filter((r) => r.status !== 'same').length;
  const sensitive = comparison?.manifest?.counts?.sensitive || 0;

  return (
    <div className="snapshots">
      <div className="snap-head">
        <div className="snap-actions">
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Label this snapshot (optional)"
            spellCheck={false}
          />
          <button className="btn btn-primary" onClick={take} disabled={busy || !scanId}>
            Take snapshot
          </button>
        </div>
        {root && (
          <div className="snap-root">
            Stored in {root}
            {retentionDays ? ` · kept ${retentionDays} days, then deleted when the next snapshot is taken` : ''}
          </div>
        )}
      </div>

      {error && <div className="notice err" style={{ whiteSpace: 'pre-line' }}>{error}</div>}
      {outcome && <div className="notice ok">{outcome}</div>}

      <div className="snap-body">
        <ul className="snap-list">
          {snapshots.length === 0 && <li className="snap-empty">No snapshots yet.</li>}
          {snapshots.map((s) => (
            <li key={s.id}>
              <button
                className={`snap-item${selected === s.id ? ' selected' : ''}`}
                onClick={() => open(s.id)}
                disabled={s.broken}
              >
                <span className="snap-when">{when(s.createdAt) || s.id}</span>
                {s.label && <span className="snap-label">{s.label}</span>}
                <span className="snap-count">
                  {s.broken ? 'unreadable manifest' : `${s.counts?.files ?? 0} files`}
                </span>
              </button>
            </li>
          ))}
        </ul>

        <div className="snap-detail">
          {!selected && <div className="empty-state">Pick a snapshot to compare it against disk.</div>}

          {selected && comparison && (
            <>
              <div className="snap-summary">
                {rows.length} files captured, {differing} differ from disk now.
              </div>

              {sensitive > 0 && (
                <div className="notice warn">
                  {sensitive} file{sensitive === 1 ? '' : 's'} in this snapshot can hold OAuth tokens
                  or machine-specific values. In place it inherits the same permissions as the
                  original, but do not copy this snapshot to a share, a USB stick or another machine
                  without thinking about that.
                </div>
              )}

              <table className="snap-table">
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.absPath} className={r.status === 'same' ? 'is-same' : ''}>
                      <td className="snap-check">
                        <input
                          type="checkbox"
                          checked={checked.has(r.absPath)}
                          onChange={() => toggle(r.absPath)}
                          disabled={r.status === 'error' || r.restorable === false}
                          title={r.restorable === false ? r.notRestorable : undefined}
                        />
                      </td>
                      <td className="snap-path" title={r.absPath}>
                        {r.absPath}
                        {r.sensitive && <span className="dot sensitive" title="May hold secrets" />}
                      </td>
                      <td className={`snap-status status-${r.status}`} title={r.restorable === false ? r.notRestorable : undefined}>
                        {STATUS_LABEL[r.status]}
                        {r.restorable === false && <span className="snap-blocked"> · cannot restore here</span>}
                      </td>
                      <td className="snap-diff-action">
                        {(r.status === 'changed' || r.status === 'missing') && (
                          <button className="btn btn-small" onClick={() => showDiff(r)} disabled={busy || !scanId}>
                            {diffPath === r.absPath ? 'Hide diff' : 'Show diff'}
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

              {diffBusy && <div className="snap-diff-state">Loading file comparison…</div>}
              {diffError && <div className="notice info snap-diff-state">Cannot show this file diff: {diffError}</div>}
              {diffResult && (
                <section className="snap-diff" aria-label="Snapshot file diff">
                  <div className="snap-diff-meta">
                    <strong>{diffResult.path}</strong>
                    <span>Snapshot: {when(diffResult.snapshotAt) || 'unknown time'}</span>
                    <span>File modified at capture: {when(diffResult.capturedMtime) || 'unknown time'}</span>
                    <span>{diffResult.missing
                      ? 'Current file: missing'
                      : `Current file modified: ${when(diffResult.currentMtime) || 'unknown time'}`}</span>
                    <span>Diff direction: snapshot → current disk</span>
                  </div>
                  <DiffView before={diffResult.before} after={diffResult.after} beforeLabel="snapshot" afterLabel="current file" />
                </section>
              )}

              <div className="snap-footer">
                <button
                  className="btn btn-primary"
                  onClick={put}
                  disabled={busy || checked.size === 0}
                >
                  Restore {checked.size} selected
                </button>
                <span className="editor-hint">
                  The files it replaces are snapshotted first, so undoing a restore puts them back. A file it
                  recreates is not removed by that undo.
                </span>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
