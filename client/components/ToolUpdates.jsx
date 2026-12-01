import React, { useEffect, useState } from 'react';
import { applyToolUpdate, getToolUpdates, savePrefs } from '../api.js';

const TOOLS = [
  { id: 'claude', label: 'Claude Code', preference: 'autoUpdateClaude' },
  { id: 'codex', label: 'Codex', preference: 'autoUpdateCodex' },
];
const STATUS = {
  idle: 'Not checked yet', running: 'Checking and applying updates…', checking: 'Checking and applying updates…',
  deferred: 'Waiting for this tool to be free', updated: 'Updated', unchanged: 'No version change',
  completed: 'Update command completed', unsupported: 'Manual update needed', error: 'Update failed',
};

export default function ToolUpdates() {
  const [data, setData] = useState(null);
  const [pending, setPending] = useState({});
  const [error, setError] = useState(null);
  const [readError, setReadError] = useState(null);
  useEffect(() => {
    let current = true;
    const refresh = () => getToolUpdates().then((next) => {
      if (current) { setData(next); setReadError(null); }
    }).catch((err) => { if (current) setReadError(err.message); });
    refresh();
    const timer = setInterval(refresh, 3000);
    return () => { current = false; clearInterval(timer); };
  }, []);
  async function change(tool, enabled) {
    setPending((previous) => ({ ...previous, [tool.id]: true }));
    setError(null);
    try {
      if (typeof enabled === 'boolean') await savePrefs({ [tool.preference]: enabled });
      else await applyToolUpdate(tool.id);
      setData(await getToolUpdates());
    } catch (err) { setError(err.message); }
    finally { setPending((previous) => ({ ...previous, [tool.id]: false })); }
  }
  return <section className="tool-updates" aria-labelledby="tool-updates-title">
    <h2 id="tool-updates-title">CLI updates</h2>
    <p className="muted">Automatically check and apply updates when LayerCake opens and every six hours while it is running.
      Updates wait while LayerCake is using that tool. Close external terminals before updating, including ones opened from LayerCake.</p>
    {(error || readError) && <p className="err-item" role="alert">{error || readError}</p>}
    {!data && !readError && <p className="muted">Reading update preferences…</p>}
    <div className="tool-update-options">{TOOLS.map((tool) => {
      const state = data?.[tool.id];
      const busy = Boolean(pending[tool.id] || ['running', 'checking'].includes(state?.status));
      return <div className="tool-update-option" key={tool.id}>
        <label><input type="checkbox" checked={state?.enabled === true} disabled={!state || pending[tool.id]}
          onChange={(event) => change(tool, event.target.checked)} /> Automatically update {tool.label}</label>
        <button className="btn btn-small" disabled={!state || busy || state.status === 'deferred'}
          onClick={() => change(tool)}>Check and apply now</button>
        {state && <div className="tool-update-result" role="status" aria-live="polite">
          <strong>{STATUS[state.status] || state.status}</strong>
          {(state.versionAfter || state.versionBefore) && <span> · {state.versionAfter || state.versionBefore}</span>}
          {state.checkedAt && <span> · Last attempt {new Date(state.checkedAt).toLocaleString()}</span>}
          {state.message && <div>{state.message}</div>}
          {state.details && <details><summary>Updater details</summary><pre>{state.details}</pre></details>}
        </div>}
      </div>;
    })}</div>
    <p className="muted">These options start off. They control LayerCake's checks; Claude Code's own updater settings still apply.
      Updates use your installed CLI's updater and download software through its normal update service.
      External sessions may not be detected. Missing or unsupported installations need a manual update.
      Store-bundled Codex is updated through the Store.
      Closing LayerCake waits for an update already in progress.</p>
  </section>;
}
