import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { attachClaudeSession, followSession, getHistory, getPrefs, getSession, getUsage, listCodexSessions, listSessions, savePrefs, startTerminal, summarizeSession } from '../api.js';
import { clock, daysUntil, inProject, pathKey, terminalIdentity, terminalTitle, tokens, toolLabel, usd, when } from '../sessionFormat.js';
import SessionDetail from './SessionDetail.jsx';
import SessionName from './SessionName.jsx';
import ProviderIcon from './ProviderIcon.jsx';
import { sessionHistory } from '../sessionHistory.js';
const TerminalPane = lazy(() => import('./TerminalPane.jsx'));

const LIST_REFRESH_MS = 15000;
/** A live session can write several times a second; the detail is re-read at most this often. */
const DETAIL_THROTTLE_MS = 2000;

function Row({ s, selected, onSelect, kind }) {
  const expiresIn = kind === 'session' ? daysUntil(s.expiresAt) : null;
  return (
    <button className={`s-row history-row provider-${s.tool}${selected ? ' selected' : ''}${s.live ? ' is-live' : ''}`}
      aria-current={selected ? 'true' : undefined} data-provider={s.tool} data-session-id={s.sessionId} onClick={() => onSelect(kind, s.sessionId)}>
      <div className="s-row-title">
        <ProviderIcon tool={s.tool} />
        {s.live && <span className="health-dot h-working" title={`running${s.status ? `, ${s.status}` : ''}`} />}
        <span className="history-row-title" title={s.title || s.preview || terminalTitle(s)}>{s.title || s.preview || terminalTitle(s)}</span>
        {s.launched && <span className="launched-badge" title="Started from LayerCake: reports exact context, cost, limits and when it waits for you">wrapped</span>}
      </div>
      <div className="s-row-meta">
        <span className="provider-label">{toolLabel(s.tool)}</span>
        {s.lastAt
          ? <time dateTime={s.lastAt} title={`Last active ${clock(s.lastAt)}`}>{when(s.lastAt)}</time>
          : <span>Activity time unknown</span>}
        {s.tool === 'claude' && <span>{s.prompts} prompt{s.prompts === 1 ? '' : 's'}</span>}
        {s.tool === 'codex' && <span>{s.branch || s.sessionId.slice(0, 8)}</span>}
        {kind === 'session' && s.tools > 0 && <span>{s.tools} tools</span>}
        {kind === 'session' && s.errors > 0 && <span className="err">{s.errors} errors</span>}
        {s.quiet === 'restart' && <span className="muted" title="Launched from LayerCake, and no report from it since LayerCake restarted">no report since restart</span>}
        {s.quiet === 'silent' && <span className="muted" title="Launched from LayerCake; it stopped reporting with no prompt open, so it has most likely stopped">stopped reporting</span>}
        {s.quiet === 'blocked' && <span className="warn" title="Launched from LayerCake, but its status line and hooks never reported: trust, --safe-mode, disableAllHooks or a managed policy">never reported</span>}
        {expiresIn != null && !s.live && expiresIn <= 7 && <span className="warn">deleted in {expiresIn}d</span>}
        {kind === 'expired' && <span className="muted">transcript gone, card kept</span>}
        {kind === 'promptOnly' && <span className="muted">prompts only</span>}
      </div>
      {s.cwd && <div className="s-row-path">{s.cwd}</div>}
    </button>
  );
}

function TerminalGroup({ title, items, selectedId, onSelect }) {
  if (!items.length) return null;
  return <section className="s-group" aria-label={title}>
    <div className="group-label">{title} <span className="s-count">{items.length}</span></div>
    {items.map((terminal) => (
      <button className={`s-row terminal-row provider-${terminal.tool}${selectedId === terminal.id ? ' selected' : ''}`} key={terminal.id}
        aria-current={selectedId === terminal.id ? 'true' : undefined} title={`${terminalTitle(terminal)}\n${terminal.cwd}`}
        onClick={() => onSelect('terminal', terminal.id)}>
        <div className="s-row-title"><ProviderIcon tool={terminal.tool} /> {terminalTitle(terminal)}</div>
        <div className="s-row-meta"><span>{terminalIdentity(terminal)}</span><span>{terminal.running ? 'Open' : 'Exited'}</span></div>
        <div className="s-row-path">{terminal.cwd}</div>
      </button>
    ))}
  </section>;
}

function KeptCard({ card, nameControls }) {
  return (
    <div className="session-pane glow-offline">
      <div className="s-head">
        <div className="s-title">{card.title}</div>
        <div className="s-health">transcript deleted</div>
      </div>
      {nameControls}
      <div className="s-meta">
        <span>{card.cwd}</span>
        <span>started {clock(card.startedAt)}</span>
        <span>last active {clock(card.lastAt)}</span>
      </div>
      <p className="muted">
        Claude Code deleted this session&apos;s transcript after its retention period. LayerCake kept the card below when it
        last saw the session; the prompts and replies themselves are gone.
      </p>
      {card.recaps?.map((r) => (
        <div key={r.at} className="recap">
          <span className="muted">Claude Code recap, {clock(r.at)}: </span>
          {r.text}
        </div>
      ))}
      <div className="stats">
        <div className="stat"><div className="stat-value">{card.prompts ?? '–'}</div><div className="stat-label">prompts</div></div>
        <div className="stat"><div className="stat-value">{card.tools ?? '–'}</div><div className="stat-label">tool calls</div></div>
        <div className="stat"><div className="stat-value">{card.filesEdited ?? '–'}</div><div className="stat-label">files edited</div></div>
        <div className="stat"><div className="stat-value">{tokens(card.tokens?.output)}</div><div className="stat-label">tokens out</div></div>
      </div>
      {card.aiSummary && (
        <div className="ai-summary">
          <div className="ai-summary-head">
            AI summary <span className="muted">· {clock(card.aiSummary.at)} · {card.aiSummary.model}</span>
          </div>
          <div className="ai-summary-text">{card.aiSummary.text}</div>
        </div>
      )}
      {card.firstPrompt && (
        <div className="turn-prompt">
          <div className="turn-label">First prompt</div>
          <pre className="turn-text">{card.firstPrompt}</pre>
        </div>
      )}
    </div>
  );
}

function PromptOnly({ id, row, nameControls }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    let alive = true;
    getHistory(id)
      .then((d) => alive && setData(d))
      .catch((e) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [id]);
  return (
    <div className="session-pane glow-offline">
      <div className="s-head">
        <div className="s-title">{row?.title}</div>
        <div className="s-health">prompts only</div>
      </div>
      {nameControls}
      <div className="s-meta">
        <span>{row?.cwd}</span>
      </div>
      <p className="muted">
        Only the prompts survive, from Claude Code&apos;s prompt history (history.jsonl). The transcript with the replies was
        deleted before LayerCake saw this session, so there is nothing else to show.
      </p>
      {error && <div className="err-item">{error}</div>}
      {data?.prompts.map((p, i) => (
        <div key={`${p.at}-${i}`} className="turn-prompt">
          <div className="turn-label">{clock(p.at)}</div>
          <pre className="turn-text">{p.text}</pre>
        </div>
      ))}
    </div>
  );
}

/**
 * Puts this window on the left half, beside the terminal the server placed on
 * the right. Browsers allow this only for app-mode and popup windows; in a
 * normal tab it silently does nothing, which is fine.
 */
function dockLeft() {
  try {
    window.moveTo(0, 0);
    window.resizeTo(Math.floor(window.screen.availWidth / 2), window.screen.availHeight);
  } catch {
    /* not permitted here */
  }
}

/**
 * `terminal` is the open terminal whose tab is chosen, or null: with one, it
 * takes the whole view and the history below stays mounted but hidden, so its
 * scope, filter and selection are there when the History tab comes back (#207).
 */
export default function SessionsView({ projectDir, scanId, terminal, terminalFocusRequest, onOpenTerminal, onShowHistory, terminals, onTerminalUpdate,
  active = true, navigation = {}, onNavigate, onEnsureScan, onResumeProject, onLaunchState }) {
  const [scopeOverride, setScope] = useState(navigation.scope || null);
  const [filter, setFilter] = useState(navigation.filter || 'all');
  const [opening, setOpening] = useState(false);
  const [launchError, setLaunchError] = useState(null);
  const [launchNote, setLaunchNote] = useState(null);
  const [external, setExternal] = useState(false);
  // On by default (owner decision 2026-11-10): without it a Codex tab can only say "Not reporting".
  const [report, setReport] = useState(true);
  // Whether closing LayerCake asks which sessions to keep (#205). Unset means it asks.
  const [askOnClose, setAskOnClose] = useState(true);
  useEffect(() => {
    getPrefs().then((prefs) => setAskOnClose(prefs.askOnClose !== false)).catch(() => {});
  }, []);
  const changeAskOnClose = (ask) => {
    setAskOnClose(ask);
    savePrefs({ askOnClose: ask }).catch(() => setAskOnClose(!ask));
  };
  const [codex, setCodex] = useState(null);
  const [codexError, setCodexError] = useState(null);
  const [codexLoading, setCodexLoading] = useState(false);
  const [list, setList] = useState(null);
  const [listError, setListError] = useState(null);
  const [selected, setSelected] = useState(navigation.selected || null);
  const [detail, setDetail] = useState(null);
  const [detailError, setDetailError] = useState(null);
  const [streamError, setStreamError] = useState(null);
  const [usage, setUsage] = useState(null);
  const [summarizing, setSummarizing] = useState(false);
  const [summaryError, setSummaryError] = useState(null);
  const lastFetch = useRef(0);
  const pending = useRef(null);
  const visible = useRef(active);
  visible.current = active;
  useEffect(() => () => { visible.current = false; }, []);
  useEffect(() => { onNavigate?.({ scope: scopeOverride, filter, selected }); }, [scopeOverride, filter, selected, onNavigate]);

  // An exited terminal chosen in the list below: its scrollback, in the detail pane.
  const exitedTerminal = selected?.kind === 'terminal' ? terminals?.find((t) => t.id === selected.id) : null;
  const scope = scopeOverride ?? (projectDir ? 'project' : 'all');
  const dir = scope === 'project' ? projectDir : null;
  const exitedTerminals = (terminals || []).filter((t) => !t.running && (!dir || inProject(t.cwd, dir)) && (filter === 'all' || t.tool === filter));
  const history = useMemo(() => sessionHistory(list, codex, filter), [list, codex, filter]);

  const codexSequence = useRef(0);
  const codexScan = dir ? scanId : null;
  const loadCodex = useCallback(async (cursor) => {
    if (!active) return;
    const seq = ++codexSequence.current;
    setCodexLoading(true);
    setCodexError(null);
    try {
      const result = await listCodexSessions(codexScan, cursor);
      if (seq !== codexSequence.current) return;
      setCodex((old) => cursor && old ? { ...result,
        sessions: [...new Map([...old.sessions, ...result.sessions].map((s) => [s.sessionId, s])).values()],
      } : result);
    } catch (err) {
      if (seq === codexSequence.current) setCodexError(err.message);
    } finally {
      if (seq === codexSequence.current) setCodexLoading(false);
    }
  }, [codexScan, active]);
  useEffect(() => {
    setCodex(null);
    if (filter !== 'claude') loadCodex();
    return () => { codexSequence.current += 1; };
  }, [loadCodex, filter]);

  // Only the latest listing may land: a slow one for the previous scope would
  // otherwise replace the list the user just switched to.
  const listSeq = useRef(0);
  const loadList = useCallback(() => {
    if (!active) return;
    const seq = ++listSeq.current;
    listSessions(dir)
      .then((l) => {
        if (seq !== listSeq.current) return;
        setList(l);
        setListError(null);
      })
      .catch((e) => {
        if (seq === listSeq.current) setListError(e.message);
      });
    getUsage()
      .then(setUsage)
      .catch(() => {});
  }, [dir, active]);

  useEffect(() => {
    if (!active) return undefined;
    loadList();
    const t = setInterval(loadList, LIST_REFRESH_MS);
    return () => clearInterval(t);
  }, [loadList, active]);

  useEffect(() => {
    if (selected || !active) return;
    if (filter !== 'codex' && !list && !listError) return;
    if (filter !== 'claude' && !codex && !codexError) return;
    const first = history[0];
    if (first) setSelected({ kind: first.kind, id: first.sessionId });
  }, [history, selected, filter, list, listError, codex, codexError, active]);

  const onLaunch = useCallback(async (tool, resume = null, cwd = projectDir) => {
    setOpening(true);
    setLaunchError(null);
    setLaunchNote(null);
    onLaunchState?.(true);
    try {
      const result = resume && onResumeProject
        ? await onResumeProject(cwd, tool, resume, { report, external })
        : await startTerminal({ scanId: onEnsureScan ? await onEnsureScan() : scanId, tool, resume, report, external });
      if (result.id) {
        // A new embedded terminal comes to the front as its own tab.
        onTerminalUpdate(result);
        if (visible.current && !resume) onOpenTerminal(result.id);
      } else {
        setLaunchNote(`${toolLabel(tool)} opened in ${result.terminal === 'console' ? 'a console window' : 'Windows Terminal'}.`);
        if (visible.current) dockLeft();
      }
    } catch (e) {
      setLaunchError(e.message);
    } finally {
      setOpening(false);
      onLaunchState?.(false);
    }
  }, [scanId, report, external, onTerminalUpdate, onOpenTerminal, onEnsureScan, onResumeProject, projectDir, onLaunchState]);

  const onAttach = useCallback(async (id) => {
    setOpening(true);
    setLaunchError(null);
    setLaunchNote(null);
    onLaunchState?.(true);
    try {
      const result = await attachClaudeSession(id, onEnsureScan ? await onEnsureScan() : scanId);
      setLaunchNote(`Claude background session opened in ${result.terminal === 'console' ? 'a console window' : 'Windows Terminal'}. Closing that terminal leaves the background session running.`);
    } catch (err) { setLaunchError(err.message); }
    finally { setOpening(false); onLaunchState?.(false); }
  }, [onEnsureScan, scanId, onLaunchState]);

  // Responses arrive in any order. One for a session that is no longer
  // selected (a slow session clicked before a fast one, a summary that
  // finished after the user moved on) must not paint over the current one.
  const currentId = useRef(null);
  currentId.current = selected?.kind === 'session' ? selected.id : null;

  // Read through a ref so a new scan does not re-run the effect below and blank the detail.
  const scanRef = useRef(scanId);
  scanRef.current = scanId;

  const loadDetail = useCallback((id) => {
    lastFetch.current = Date.now();
    return getSession(id, scanRef.current)
      .then((d) => {
        if (currentId.current !== id) return;
        setDetail(d);
        setDetailError(null);
      })
      .catch((e) => {
        if (currentId.current === id) setDetailError(e.message);
      });
  }, []);

  useEffect(() => {
    setDetail(null);
    setSummaryError(null);
    setStreamError(null);
    if (!active || !selected || selected.kind !== 'session') return undefined;
    loadDetail(selected.id);
    // Follow it: the stream says when something moved, the detail says what.
    const stop = followSession(selected.id, {
      onUpdate: (u) => {
        setDetail((d) => (d && d.sessionId === selected.id ? { ...d, health: u.health } : d));
        const wait = DETAIL_THROTTLE_MS - (Date.now() - lastFetch.current);
        clearTimeout(pending.current);
        pending.current = setTimeout(() => loadDetail(selected.id), Math.max(0, wait));
      },
      onError: (m) => setStreamError(m),
    });
    return () => {
      stop();
      clearTimeout(pending.current);
    };
  }, [selected, loadDetail, active]);

  const onSummarize = useCallback(async () => {
    if (!detail) return;
    const id = detail.sessionId;
    setSummarizing(true);
    setSummaryError(null);
    try {
      await summarizeSession(id);
      if (currentId.current === id) await loadDetail(id);
    } catch (e) {
      if (currentId.current === id) setSummaryError(e.message);
    } finally {
      setSummarizing(false);
      getUsage().then(setUsage).catch(() => {});
    }
  }, [detail, loadDetail]);

  // A saved chat's name (#221): after a change the history and the open detail are read again.
  const nameControls = (tool, sessionId, name) => (
    <SessionName key={`${tool}:${sessionId}`} tool={tool} sessionId={sessionId} name={name}
      onChanged={() => {
        if (tool === 'codex') loadCodex();
        else {
          loadList();
          if (currentId.current === sessionId) loadDetail(sessionId);
        }
      }} />
  );
  const cardName = (card) => ({ title: card.title, source: card.titleSource, at: card.nameAt });

  const onSelect = (kind, id) => {
    // A running terminal lives in its tab; only an exited one opens here.
    if (kind === 'terminal' && terminals?.find((t) => t.id === id)?.running) return onOpenTerminal(id);
    setSelected({ kind, id });
  };
  const rowFor = (kind, id) => (kind === 'expired' ? list?.expired : list?.promptOnly)?.find((s) => s.sessionId === id);
  const codexSession = selected?.kind === 'codex' ? codex?.sessions.find((s) => s.sessionId === selected.id) : null;
  const openFor = (tool, id) => terminals?.find((t) => t.running && t.tool === tool && t.sessionId === id);
  const codexTerminal = codexSession && openFor('codex', codexSession.sessionId);
  const claudeTerminal = selected && ['session', 'expired', 'promptOnly'].includes(selected.kind) && openFor('claude', selected.id);
  // The saved chat behind a terminal, for its "View transcript" button.
  const historyOf = (t) => {
    const kinds = t.tool === 'codex' ? [['codex', codex?.sessions]]
      : [['session', list?.sessions], ['expired', list?.expired], ['promptOnly', list?.promptOnly]];
    const kind = t.sessionId && kinds.find(([, items]) => items?.some((s) => s.sessionId === t.sessionId))?.[0];
    return kind ? { kind, id: t.sessionId } : null;
  };
  const pane = (t) => {
    const linked = historyOf(t);
    return (
      <Suspense fallback={<div className="empty-state">Opening terminal…</div>}>
        <TerminalPane key={t.id} terminal={t} onUpdate={onTerminalUpdate}
          focusRequest={terminal?.id === t.id ? terminalFocusRequest : undefined}
          historyLabel={linked?.kind === 'session' ? 'View transcript' : 'Chat details'}
          onOpenHistory={linked ? () => { setSelected(linked); onShowHistory(); } : null} />
      </Suspense>
    );
  };

  return (
    <>
    {terminal && active && <><div className="session-launch-bar"><span>Start in <code>{projectDir}</code></span>
      <button className="btn btn-small" disabled={opening || !scanId} onClick={() => onLaunch('claude')}>New Claude Code</button>
      <button className="btn btn-small" disabled={opening || !scanId} onClick={() => onLaunch('codex')}>New Codex</button>
      <button className="btn btn-small" onClick={onShowHistory}>History and launch options</button>
      {launchError && <span className="err-item" role="alert">{launchError}</span>}
      {launchNote && <span>{launchNote}</span>}
    </div><div className="s-terminal">{pane(terminal)}</div></>}
    <div className="sessions" hidden={Boolean(terminal)}>
      <div className="s-list">
        <div className="s-scope">
          <button className={scope === 'project' ? 'active' : ''} disabled={!projectDir} onClick={() => { setScope('project'); setList(null); setSelected(null); }} title={projectDir || 'Scan a directory first'}>
            This project
          </button>
          <button className={scope === 'all' ? 'active' : ''} onClick={() => { setScope('all'); setList(null); setSelected(null); }}>
            All projects
          </button>
        </div>
        <div className="s-scope" aria-label="Filter sessions by tool">
          {['all', 'claude', 'codex'].map((tool) => (
            <button key={tool} className={filter === tool ? 'active' : ''} aria-pressed={filter === tool}
              onClick={() => { setFilter(tool); setSelected(null); }}>{tool === 'all' ? 'All tools' : toolLabel(tool)}</button>
          ))}
        </div>
        <div className="s-launch">
          <div className="launch-destination">Start in <code>{projectDir}</code></div>
          <div className="terminal-actions">
            <button className="btn btn-small" onClick={() => onLaunch('claude')} disabled={!scanId || opening}>New Claude Code</button>
            <button className="btn btn-small" onClick={() => onLaunch('codex')} disabled={!scanId || opening || codexLoading}>New Codex</button>
          </div>
          <label><input type="checkbox" disabled={!scanId || opening} checked={external} onChange={(e) => setExternal(e.target.checked)} /> Open in Windows Terminal</label>
          <label><input type="checkbox" disabled={!scanId || opening || external} checked={report && !external} onChange={(e) => setReport(e.target.checked)} /> Share Codex activity with LayerCake (its tab&apos;s state, and the Castle)</label>
          <label title="When LayerCake closes with sessions running here, a small window asks which to keep. Unticked, the sessions marked Keep on their tabs are kept and the rest end.">
            <input type="checkbox" id="ask-on-close" checked={askOnClose} onChange={(e) => changeAskOnClose(e.target.checked)} /> Ask which sessions to keep when LayerCake closes</label>
          {!scanId && <span className="muted">Scan a working directory to start or resume a session.</span>}
        </div>
        {launchNote && <div className="launch-note">{launchNote}</div>}
        {launchError && <div className="err-item">{launchError}</div>}
        <section className="s-group session-history" aria-label="Session history">
          <div className="group-label terminal-actions">History <span className="s-count">{history.length}</span>
            <button className="btn btn-small" disabled={codexLoading && filter !== 'claude'} onClick={() => {
              if (filter !== 'codex') loadList();
              if (filter !== 'claude') loadCodex();
            }}>Refresh history</button>
          </div>
          <div className="s-group-note">Last active, newest first</div>
          {filter !== 'codex' && listError && <div className="err-item">Claude Code: {listError}</div>}
          {filter !== 'codex' && !list && !listError && <div className="s-group-note">Reading Claude Code history…</div>}
          {filter !== 'claude' && codexError && <div className="err-item">Codex: {codexError}</div>}
          {filter !== 'claude' && codexLoading && <div className="s-group-note">Reading Codex history…</div>}
          {filter !== 'claude' && codex?.nextCursor && <div className="s-group-note">
            Older Codex chats have not been loaded.{' '}
            <button className="btn btn-small" disabled={codexLoading} onClick={() => loadCodex(codex.nextCursor)}>More Codex chats</button>
          </div>}
          {history.map((s) => <Row key={`${s.kind}:${s.sessionId}`} s={s} kind={s.kind}
            selected={selected?.kind === s.kind && selected.id === s.sessionId} onSelect={onSelect} />)}
          {!history.length && (filter === 'codex' || list || listError) && (filter === 'claude' || codex || codexError)
            && (filter === 'codex' || !listError) && (filter === 'claude' || !codexError)
            && <div className="empty-state">No saved sessions for {dir || 'any project'}.</div>}
        </section>
        <TerminalGroup title="Exited terminals" items={exitedTerminals} selectedId={exitedTerminal?.id} onSelect={onSelect} />
        {usage && (
          <div className="usage-note" title={`Kept in ${usage.dataRoot}`}>
            LayerCake&apos;s own Claude usage: {usage.totals.summaries} AI summar{usage.totals.summaries === 1 ? 'y' : 'ies'}
            {' '}and {usage.totals.names} automatic naming attempt{usage.totals.names === 1 ? '' : 's'}
            {usage.totals.runs > 0 && `, ${tokens(usage.totals.inputTokens)} in, ${tokens(usage.totals.outputTokens)} out, ${usd(usage.totals.costUSD)}`}
            {usage.totals.interrupted > 0 && (
              <span className="warn" title="LayerCake stopped during these runs, so their usage was never reported">
                {' '}({usage.totals.interrupted} interrupted, usage unknown)
              </span>
            )}
            . Everything else here reads files and uses none.
          </div>
        )}
      </div>

      <div className="s-detail">
        {selected?.kind === 'terminal' && (exitedTerminal
          ? pane(exitedTerminal)
          : <div className="empty-state">{terminals ? 'This terminal has closed. Choose a saved session to resume.' : 'Looking for the terminal…'}</div>)}
        {codexSession && <section className="terminal-head">
          <div>
            <h2>{codexSession.title || codexSession.preview || terminalTitle(codexSession)}</h2>
            <div>Codex · {codexSession.sessionId.slice(0, 8)}{codexSession.branch ? ` · ${codexSession.branch}` : ''}</div>
            <code>{codexSession.cwd}</code>
            {codexSession.preview && codexSession.title && <p>{codexSession.preview}</p>}
            {nameControls('codex', codexSession.sessionId, codexSession.name)}
          </div>
          {codexTerminal
            ? <button className="btn btn-small" onClick={() => onSelect('terminal', codexTerminal.id)}>Open terminal</button>
            : <button className="btn btn-small" disabled={opening || codexLoading || !scanId || pathKey(codexSession.cwd) !== pathKey(projectDir || '')}
                onClick={() => onLaunch('codex', codexSession.sessionId, codexSession.cwd)}>Resume in Codex</button>}
          {!codexTerminal && pathKey(codexSession.cwd) !== pathKey(projectDir || '') && <button className="btn btn-small" disabled={opening} onClick={() => onLaunch('codex', codexSession.sessionId, codexSession.cwd)}>Open project and resume here</button>}
        </section>}
        {streamError && selected?.kind === 'session' && <div className="err-item">Live updates stopped: {streamError}</div>}
        {selected?.kind === 'session' && detailError && <div className="err-item">{detailError}</div>}
        {claudeTerminal && <button className="btn btn-small" onClick={() => onSelect('terminal', claudeTerminal.id)}>Open terminal</button>}
        {!selected && <div className="empty-state">Pick a session on the left.</div>}
        {selected?.kind === 'session' && !detail && !detailError && <div className="empty-state">Reading transcript…</div>}
        {selected?.kind === 'session' && detail && (
          <SessionDetail detail={detail} nameControls={nameControls('claude', detail.sessionId, cardName(detail.card))} onSummarize={onSummarize} summarizing={summarizing} summaryError={summaryError}
            onResume={claudeTerminal ? null : () => onLaunch('claude', detail.sessionId, detail.cwd || projectDir)} resuming={opening ? { busy: true } : null}
            onAttach={claudeTerminal ? null : () => onAttach(detail.sessionId)}
            onOpenProject={onResumeProject ? () => onLaunch('claude', detail.sessionId, detail.cwd) : null} />
        )}
        {selected?.kind === 'expired' && rowFor('expired', selected.id) && <KeptCard card={rowFor('expired', selected.id)}
          nameControls={nameControls('claude', selected.id, cardName(rowFor('expired', selected.id)))} />}
        {selected?.kind === 'promptOnly' && <PromptOnly id={selected.id} row={rowFor('promptOnly', selected.id)}
          nameControls={rowFor('promptOnly', selected.id) && nameControls('claude', selected.id, cardName(rowFor('promptOnly', selected.id)))} />}
      </div>
    </div>
    </>
  );
}
