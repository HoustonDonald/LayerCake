import React, { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { terminalAction, watchTerminal } from '../api.js';
import { terminalIdentity, terminalTitle } from '../sessionFormat.js';
import SessionName from './SessionName.jsx';
import { openWebLink } from '../external.js';

export default function TerminalPane({ terminal, onUpdate, historyLabel, onOpenHistory, focusRequest }) {
  const container = useRef(null);
  const terminalInstance = useRef(null);
  const update = useRef(onUpdate);
  update.current = onUpdate;
  const [generation, setGeneration] = useState(0);
  const [connection, setConnection] = useState('Connecting…');
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState(false);
  const [closing, setClosing] = useState(false);
  const { id } = terminal;

  useEffect(() => {
    let alive = true;
    let controller = null;
    let accepting = false;
    let size = '';
    let queue = Promise.resolve();
    const term = new Terminal({ cursorBlink: true, scrollback: 2000, fontSize: 14, convertEol: false,
      fontFamily: '"Cascadia Mono", Consolas, monospace', theme: { background: '#171b21', foreground: '#edf0f3' },
      linkHandler: {
        activate: (_event, url) => { void openWebLink(url).catch((err) => { if (alive) setError(err.message); }); },
        hover: (_event, url) => { if (container.current) container.current.title = url; },
        leave: () => container.current?.removeAttribute('title'),
        allowNonHttpProtocols: false,
      } });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(container.current);
    terminalInstance.current = term;
    setConnection('Connecting…');
    setError(null);
    const send = (action, body) => {
      const lease = controller;
      if (!lease) return;
      queue = queue.then(async () => {
        if (alive && controller === lease) await terminalAction(id, action, { ...body, controller: lease });
      }).catch((err) => { if (alive && err.code !== 'ETERMINALCLOSED') setError(err.message); });
    };
    const measure = () => {
      if (!container.current?.clientWidth || !container.current?.clientHeight) return;
      fit.fit();
      const cols = Math.max(2, Math.min(term.cols, 500));
      const rows = Math.max(2, Math.min(term.rows, 250));
      if (controller && accepting && size !== `${cols}x${rows}`) {
        size = `${cols}x${rows}`;
        send('resize', { cols, rows });
      }
    };
    const observer = new ResizeObserver(measure);
    observer.observe(container.current);
    const input = term.onData((data) => {
      if (!accepting) return;
      for (let start = 0; start < data.length;) {
        let end = Math.min(start + 16000, data.length);
        if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end -= 1;
        send('input', { data: data.slice(start, end) });
        start = end;
      }
    });
    const unwatch = watchTerminal(id, {
      onEvent: (name, payload) => {
        if (!alive) return;
        if (name === 'ready') {
          controller = payload.controller;
          accepting = payload.first;
          term.write(payload.data, () => {
            if (!alive || !controller) return;
            accepting = true;
            setConnection(null);
            measure();
          });
        }
        if (name === 'output') term.write(payload.data);
        if (name === 'state') update.current(payload);
        if (name === 'replaced') {
          controller = null;
          accepting = false;
          setConnection('This terminal is open in another window.');
          unwatch();
        }
      },
      onError: (message) => {
        if (!alive) return;
        accepting = false;
        controller = null;
        setConnection(message);
      },
    });
    measure();
    return () => {
      alive = false;
      observer.disconnect();
      unwatch();
      input.dispose();
      terminalInstance.current = null;
      term.dispose();
    };
  }, [id, generation]);

  // Mounting opens a session; a new request also covers selecting its current tab.
  // Hidden history panes and project dialogs must keep their own keyboard focus.
  useEffect(() => {
    const screen = container.current;
    if (!screen?.getClientRects().length || screen.closest('[hidden]') || editing ||
        document.querySelector('[role="dialog"][aria-modal="true"]')) return;
    terminalInstance.current?.focus();
  }, [id, generation, focusRequest]);

  // The hand-off (#205): the embedded process ends and the same chat is
  // resumed in Windows Terminal. Said in the prompt, because a step in
  // progress does not survive it.
  async function moveOut() {
    if (!window.confirm(`Move ${terminalTitle(terminal)} to Windows Terminal?\n\nIts embedded terminal ends and the same chat reopens in Windows Terminal. A step in progress, or a prompt it is waiting on, is lost; the chat is kept.`)) return;
    setClosing(true);
    try { await terminalAction(id, 'handoff'); }
    catch (err) { setClosing(false); setError(err.message); }
  }

  async function close() {
    if (!window.confirm(`Close ${terminalTitle(terminal)}?`)) return;
    setClosing(true);
    try { await terminalAction(id, 'close'); }
    catch (err) { setClosing(false); setError(err.message); }
  }

  return (
    <section className="terminal-pane" aria-label="Session terminal">
      <header className="terminal-head">
        <div>
          <h2 title={terminalTitle(terminal)}>{terminalTitle(terminal)}</h2>
          <div>{terminalIdentity(terminal)}
            {' · '}{terminal.running ? 'Terminal open' : `Exited${terminal.exitCode == null ? '' : ` (${terminal.exitCode})`}`}
          </div>
          <code>{terminal.cwd}</code>
        </div>
        <div className="terminal-actions">
          {onOpenHistory && <button className="btn btn-small" onClick={onOpenHistory}>{historyLabel}</button>}
          {/* In the header's own button row: another row would cost the terminal a line. */}
          <SessionName tool={terminal.tool} sessionId={terminal.sessionId} name={terminal.name} onEditing={setEditing}
            rename={async (title) => onUpdate(await terminalAction(id, 'rename', { title }))} />
          {terminal.running && <button className="btn btn-small" disabled={closing} onClick={moveOut}>Move to Windows Terminal</button>}
          {terminal.running && <button className="btn btn-small" disabled={closing} onClick={close}>Close terminal</button>}
        </div>
      </header>
      {connection && <div className="terminal-actions muted">
        {connection}
        {connection !== 'Connecting…' && <button className="btn btn-small" onClick={() => setGeneration((n) => n + 1)}>Reconnect</button>}
      </div>}
      {error && <div className="err-item" role="alert">{error}</div>}
      {terminal.running && terminal.reportsActivity && terminal.tool === 'codex' && !terminal.activitySeen &&
        <div className="muted">Review LayerCake’s reporting hooks when Codex prompts, or open <code>/hooks</code>.</div>}
      <div className="terminal-screen" ref={container} />
    </section>
  );
}
