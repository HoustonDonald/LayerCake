import React, { useEffect, useState } from 'react';
import { getPrefs, savePrefs } from '../api.js';
import { HUD_FIELDS, HUD_DEFAULTS, hudLayout, formatClaudeHud, fitHud, claudeHudValues,
  CLAUDE_HUD_SAMPLE, CODEX_HUD_SAMPLE } from '../../shared/hud.js';

export default function HudBuilder({ active }) {
  const [tool, setTool] = useState('claude');
  const [layouts, setLayouts] = useState(null);
  const [saved, setSaved] = useState(null);
  const [columns, setColumns] = useState(80);
  const [limited, setLimited] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    let alive = true;
    getPrefs().then((prefs) => {
      if (!alive) return;
      const next = Object.fromEntries(['claude', 'codex'].map((id) => [id, hudLayout(id, prefs.hud?.[id])]));
      setLayouts(next); setSaved(next);
    }).catch((err) => { if (alive) setError(err.message); });
    return () => { alive = false; };
  }, []);

  const layout = layouts?.[tool];
  const label = tool === 'claude' ? 'Claude' : 'Codex';
  const dirty = layout && JSON.stringify(layout) !== JSON.stringify(saved[tool]);
  const update = (next) => { setLayouts((old) => ({ ...old, [tool]: next })); setNotice(''); };
  const toggle = (id) => update({ ...layout, fields: layout.fields.includes(id)
    ? layout.fields.filter((field) => field !== id) : [...layout.fields, id] });
  const move = (index, offset) => {
    const fields = [...layout.fields];
    [fields[index], fields[index + offset]] = [fields[index + offset], fields[index]];
    update({ ...layout, fields });
  };
  async function save() {
    const selectedTool = tool;
    const selectedLayout = layout;
    setSaving(true); setError(null); setNotice('');
    try {
      const prefs = await savePrefs({ hud: { [selectedTool]: selectedLayout } });
      const result = hudLayout(selectedTool, prefs.hud?.[selectedTool]);
      setSaved((old) => ({ ...old, [selectedTool]: result }));
      setLayouts((old) => ({ ...old, [selectedTool]: result }));
      setNotice(`${selectedTool === 'claude' ? 'Claude' : 'Codex'} HUD saved. It applies to the next session you start or resume.`);
    } catch (err) { setError(err.message); }
    finally { setSaving(false); }
  }

  let preview;
  let unavailable = [];
  if (layout) {
    const now = Date.now();
    const sample = tool === 'claude' ? { ...CLAUDE_HUD_SAMPLE, rate_limits: {
      five_hour: { used_percentage: 12, resets_at: now / 1000 + 7200 },
      seven_day: { used_percentage: 36, resets_at: now / 1000 + 172800 },
    } } : CODEX_HUD_SAMPLE;
    const input = limited ? tool === 'claude'
      ? { model: sample.model, workspace: sample.workspace, version: sample.version }
      : Object.fromEntries(Object.entries(sample).filter(([id]) => ['model-with-reasoning', 'model', 'reasoning', 'project-name', 'current-dir', 'codex-version'].includes(id))) : sample;
    const values = tool === 'claude' ? claudeHudValues(input) : input;
    preview = tool === 'claude' ? formatClaudeHud(input, layout, { columns }) : fitHud(layout.fields, values, { columns });
    unavailable = layout.fields.filter((id) => !values[id]);
  }
  const names = (ids) => ids.map((id) => HUD_FIELDS[tool].find(([field]) => field === id)?.[1]).join(', ');

  return <section className="hud-builder project-workspace" hidden={!active} aria-label="HUD Builder">
    <header className="hud-heading"><h1>HUD Builder</h1>
      <p>Choose what appears beneath your terminal prompt. Each provider has one default across your projects.</p>
      <p className="muted">Saved layouts apply when you start or resume a session through LayerCake. Running sessions keep their layout. Sessions started elsewhere use their own settings.</p>
    </header>
    <div className="s-scope hud-tabs" role="tablist" aria-label="HUD provider">
      {['claude', 'codex'].map((id) => <button key={id} id={`hud-tab-${id}`} className={tool === id ? 'active' : ''} role="tab" aria-selected={tool === id}
        aria-controls="hud-panel" disabled={saving} onClick={() => { setTool(id); setNotice(''); }}>
        {id === 'claude' ? 'Claude Code' : 'Codex'}{layouts && JSON.stringify(layouts[id]) !== JSON.stringify(saved[id]) ? ' *' : ''}
      </button>)}
    </div>
    {error && <p className="err-item" role="alert">{error}</p>}
    {!layout ? <p>{error ? 'Could not load HUD preferences. Reopen LayerCake to try again.' : 'Loading HUD preferences…'}</p> :
      <div id="hud-panel" role="tabpanel" aria-labelledby={`hud-tab-${tool}`} className="hud-content">
        <div className="hud-controls">
          <h2>Available fields</h2>
          <p className="muted">Select a field to add it to the end of the HUD.</p>
          <div className="hud-fields">{HUD_FIELDS[tool].map(([id, name, description]) => <label key={id}>
            <input type="checkbox" disabled={saving} checked={layout.fields.includes(id)} onChange={() => toggle(id)} />
            <span><strong>{name}</strong><small>{description}</small></span>
          </label>)}</div>
        </div>
        <div className="hud-layout">
          <h2>Display order</h2>
          <p className="muted">Put the fields you care about most first.</p>
          <ol className="hud-order">{layout.fields.map((id, index) => <li key={id}>
            <span>{names([id])}</span>
            <button className="btn btn-small" disabled={saving || index === 0} aria-label={`Move ${names([id])} up`} onClick={() => move(index, -1)}>↑</button>
            <button className="btn btn-small" disabled={saving || index === layout.fields.length - 1} aria-label={`Move ${names([id])} down`} onClick={() => move(index, 1)}>↓</button>
          </li>)}</ol>
          {!layout.fields.length && <p className="muted">No fields selected. The custom HUD will be hidden.</p>}
          {tool === 'claude' && <label className="hud-option">Maximum rows <select value={layout.rows} disabled={saving} onChange={(e) => update({ ...layout, rows: Number(e.target.value) })}>
            <option value={1}>1 row</option><option value={2}>2 rows</option>
          </select></label>}
          <div className="hud-preview-head"><h2>Preview</h2>
            <label>Terminal width <select value={columns} onChange={(e) => setColumns(Number(e.target.value))}>
              <option value={40}>40 columns</option><option value={80}>80 columns</option><option value={120}>120 columns</option>
            </select></label>
          </div>
          <label className="hud-option"><input type="checkbox" checked={limited} onChange={(e) => setLimited(e.target.checked)} /> Show limited data</label>
          <div className="hud-preview-scroll"><pre className="hud-preview" style={{ width: `${preview.width}ch` }} aria-label={`${label} HUD preview`}>{preview.text || '(HUD hidden)'}</pre></div>
          <p className="muted">Sample data{tool === 'codex' ? '. Illustrative preview: Codex controls its footer’s final formatting, wrapping, and colors.'
            : '. Claude shortens long fields and leaves out lower-priority fields when space runs out. Very short terminals use one row.'}</p>
          {preview.omitted.length > 0 && <p className="warn">{tool === 'codex' ? 'May need more space' : 'Omitted at this width'}: {names(preview.omitted)}.</p>}
          {unavailable.length > 0 && <p className="muted">Not reported in this example: {names(unavailable)}. Unavailable fields are omitted.</p>}
          <div className="hud-save-actions">
            <button className="btn" disabled={saving} onClick={() => update(hudLayout(tool, HUD_DEFAULTS[tool]))}>Restore defaults</button>
            <button className="btn btn-primary" disabled={saving || !dirty} onClick={save}>{saving ? 'Saving…' : `Save ${label} HUD`}</button>
            <span className="muted">{dirty ? 'Unsaved changes' : 'Layout saved'}</span>
          </div>
          <p role="status">{notice}</p>
        </div>
      </div>}
  </section>;
}
