import React, { useEffect, useState } from 'react';

import { getNaming, setSessionName } from '../api.js';
import { NAME_SOURCES, when } from '../sessionFormat.js';

/** A name the user chose, or one kept as theirs: it stays until they hand it back (#221). */
const HELD = new Set(['you', 'custom', 'provider']);

/**
 * Where a chat's name came from, and the ways to change it. For an open
 * terminal `rename` goes through its route, which also takes a name before the
 * chat has an id; a saved chat uses the session's own route.
 */
export default function SessionName({ tool, sessionId, name, rename, onChanged, onEditing }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  // Whether "Use automatic name" can be chosen: null until known.
  const [automatic, setAutomatic] = useState(null);
  const source = name?.source || 'neutral';
  const held = HELD.has(source);

  useEffect(() => {
    if (!held || !sessionId) return undefined;
    let alive = true;
    getNaming().then((n) => alive && setAutomatic(tool === 'codex' ? n.codex : n.enabled)).catch(() => {});
    return () => { alive = false; };
  }, [held, sessionId, tool]);

  const edit = (on) => {
    setEditing(on);
    onEditing?.(on);
  };

  async function run(work) {
    setBusy(true);
    setError(null);
    try {
      await work();
      onChanged?.();
      return true;
    } catch (err) {
      setError(err.message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  const save = (title) => (rename ? rename(title) : setSessionName(tool, sessionId, 'rename', title));

  async function submit(event) {
    event.preventDefault();
    if (await run(() => save(draft))) edit(false);
  }

  return (
    <div className="session-name">
      <div className="terminal-actions">
        <span className="muted session-name-source">
          {NAME_SOURCES[source] || source}
          {source === 'auto' && name.at ? ` · updated ${when(name.at)}` : ''}
        </span>
        <button type="button" className="btn btn-small" disabled={busy}
          onClick={() => { setDraft(source === 'neutral' ? '' : name.title.slice(0, 80)); edit(true); }}>Rename</button>
        {(source === 'auto' || source === 'ai') && (
          <button type="button" className="btn btn-small" disabled={busy} title="Pin this name, so it stays as it is"
            onClick={() => run(() => save(name.title.slice(0, 80)))}>Keep this name</button>
        )}
        {held && sessionId && automatic === true && (
          <button type="button" className="btn btn-small" disabled={busy}
            title="Let LayerCake name this session again, from its next completed turn"
            onClick={() => run(() => setSessionName(tool, sessionId, 'auto'))}>Use automatic name</button>
        )}
        {held && sessionId && automatic === false && (
          <button type="button" className="btn btn-small"
            title="Automatic naming is off. It is turned on in User Settings; opening the setting does not turn it on."
            onClick={() => window.dispatchEvent(new CustomEvent('layercake:naming-settings'))}>Automatic naming settings</button>
        )}
      </div>
      {editing && (
        <form className="terminal-actions" onSubmit={submit}>
          <input aria-label="Task name" placeholder="Task name" autoFocus maxLength={80} value={draft} onChange={(e) => setDraft(e.target.value)} required />
          <button className="btn btn-small" type="submit" disabled={busy}>Save name</button>
          <button className="btn btn-small" type="button" onClick={() => edit(false)}>Cancel</button>
        </form>
      )}
      {error && <div className="err-item" role="alert">{error}</div>}
    </div>
  );
}
