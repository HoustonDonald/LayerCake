import React, { useEffect, useRef, useState } from 'react';

export default function OpenProjectDialog({ recent, onOpen, onClose }) {
  const [dir, setDir] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const dialog = useRef(null);
  const previousFocus = useRef(document.activeElement);
  useEffect(() => { dialog.current?.querySelector('input')?.focus(); return () => previousFocus.current?.focus(); }, []);
  const submit = async (value) => {
    if (busy || !value.trim()) return;
    setBusy(true); setError(null);
    try { if (await onOpen(value.trim())) onClose(); }
    catch (err) { setError(err.message); }
    finally { setBusy(false); }
  };
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <section ref={dialog} className="project-dialog" role="dialog" aria-modal="true" aria-labelledby="open-project-title" onKeyDown={(event) => {
      if (event.key === 'Escape' && !busy) onClose();
      if (event.key === 'Tab') {
        const items = [...dialog.current.querySelectorAll('button:not(:disabled), input:not(:disabled)')];
        const first = items[0]; const last = items.at(-1);
        if (event.shiftKey && event.target === first) { event.preventDefault(); last?.focus(); }
        if (!event.shiftKey && event.target === last) { event.preventDefault(); first?.focus(); }
      }
    }}>
      <h2 id="open-project-title">Open project</h2>
      <p>Each folder gets its own configuration views and terminal sessions.</p>
      <form className="path-form" onSubmit={(event) => { event.preventDefault(); submit(dir); }}>
        <input aria-label="Project folder" value={dir} disabled={busy} onChange={(event) => setDir(event.target.value)} placeholder="C:\dev\my-project" spellCheck={false} autoComplete="off" />
        <button className="btn btn-primary" disabled={busy || !dir.trim()}>{busy ? 'Opening…' : 'Open'}</button>
      </form>
      {error && <p className="err-item" role="alert">{error}</p>}
      {recent.length > 0 && <><h3>Recent projects</h3><div className="project-recent">{recent.map((p) => <button className="chip" key={p} disabled={busy} onClick={() => submit(p)}>{p}</button>)}</div></>}
      <div className="terminal-actions"><button className="btn" disabled={busy} onClick={onClose}>Cancel</button></div>
    </section>
  </div>;
}
