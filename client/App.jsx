import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getManifest, getPrefs, getTerminalStates, listTerminals, savePrefs, scan, startTerminal, terminalAction } from './api.js';
import ProjectWorkspace from './ProjectWorkspace.jsx';
import ProjectTabs from './components/ProjectTabs.jsx';
import OpenProjectDialog from './components/OpenProjectDialog.jsx';
import ToolSettings, { ToolSelector } from './components/ToolSettings.jsx';
import ToolUpdates from './components/ToolUpdates.jsx';
import SessionNaming from './components/SessionNaming.jsx';
import HudBuilder from './components/HudBuilder.jsx';
import { projectColors, projectKey, projectName, restoreProjects, MAX_PROJECTS } from './projects.js';
import { terminalTitle, toolLabel } from './sessionFormat.js';

export default function App() {
  const [projects, setProjects] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [globalView, setGlobalView] = useState(null);
  const [ready, setReady] = useState(false);
  const [recent, setRecent] = useState([]);
  const [opening, setOpening] = useState(false);
  const [allSessions, setAllSessions] = useState(false);
  const [error, setError] = useState(null);
  const [terminals, setTerminals] = useState(null);
  const [terminalRules, setTerminalRules] = useState(null);
  const [terminalRequest, setTerminalRequest] = useState(null);
  const [closing, setClosing] = useState(null);
  const [closeBusy, setCloseBusy] = useState(false);
  const [launching, setLaunching] = useState(null);
  const [pendingLaunches, setPendingLaunches] = useState(() => new Set());
  const [navigationRevision, setNavigationRevision] = useState(0);
  const [configRevisions, setConfigRevisions] = useState({});
  const [userTool, setUserTool] = useState('claude');
  const [build, setBuild] = useState(null);
  const [userNavigation, setUserNavigation] = useState(null);
  const [userFile, setUserFile] = useState(null);
  const projectsRef = useRef(projects);
  const activeRef = useRef(activeId);
  const terminalRef = useRef(terminals);
  const controls = useRef(new Map());
  const navigation = useRef({});
  const terminalRevision = useRef(0);
  const launchRef = useRef(null);
  const preferencesLoaded = useRef(false);
  const viewRef = useRef(globalView);
  projectsRef.current = projects;
  activeRef.current = activeId;
  terminalRef.current = terminals;
  viewRef.current = globalView;

  useEffect(() => {
    let alive = true;
    getPrefs().then((prefs) => {
      if (!alive) return;
      const restored = restoreProjects(prefs);
      preferencesLoaded.current = true;
      navigation.current = Object.fromEntries(restored.projects.map((p) => [p.id, p.navigation]));
      setProjects(restored.projects);
      setActiveId(restored.activeId);
      setRecent(prefs.recent || []);
    }).catch((err) => alive && setError(`Could not restore projects: ${err.message}`))
      .finally(() => alive && setReady(true));
    return () => { alive = false; };
  }, []);

  // Which LayerCake is serving this page (#236): a window can belong to an
  // older one left running, and the header is where that shows.
  useEffect(() => {
    let alive = true;
    getManifest().then((m) => alive && setBuild(m.app || null)).catch(() => {});
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (!ready || !preferencesLoaded.current) return undefined;
    const timer = setTimeout(() => {
      savePrefs({
        openProjects: projects.map((p) => ({ dir: p.dir, navigation: navigation.current[p.id] || {} })),
        activeProject: projects.find((p) => p.id === activeId)?.dir || null,
        lastDir: projects.find((p) => p.id === activeId)?.dir || null,
        recent,
      }).catch((err) => setError(`Could not remember projects: ${err.message}`));
    }, 200);
    return () => clearTimeout(timer);
  }, [ready, projects, activeId, recent, navigationRevision]);

  const register = useCallback((id, control) => {
    if (control) controls.current.set(id, control);
    else controls.current.delete(id);
  }, []);
  const onNavigate = useCallback((id, value) => {
    if (JSON.stringify(navigation.current[id]) === JSON.stringify(value)) return;
    navigation.current[id] = value;
    setNavigationRevision((n) => n + 1);
  }, []);
  const canLeave = () => !activeRef.current || controls.current.get(activeRef.current)?.leave() !== false;
  const activate = (id) => {
    if ((id !== activeRef.current || globalView) && !canLeave()) return false;
    setActiveId(id);
    setGlobalView(null);
    setAllSessions(false);
    return true;
  };

  const updateTerminal = useCallback((terminal) => {
    terminalRevision.current += 1;
    const current = terminalRef.current || [];
    const next = current.some((t) => t.id === terminal.id)
      ? current.map((t) => t.id === terminal.id ? { ...t, ...terminal } : t)
      : [terminal, ...current];
    terminalRef.current = next;
    setTerminals(next);
  }, []);
  useEffect(() => {
    getTerminalStates().then(setTerminalRules).catch(() => {});
    let alive = true;
    let timer;
    const poll = async () => {
      const revision = terminalRevision.current;
      try {
        const items = await listTerminals();
        if (alive && revision === terminalRevision.current) { terminalRef.current = items; setTerminals(items); }
      } catch { /* The last known sessions remain visible while disconnected. */ }
      if (alive) timer = setTimeout(poll, 2500);
    };
    poll();
    return () => { alive = false; clearTimeout(timer); };
  }, []);

  const addProject = (dir, lineage = null) => {
    const id = projectKey(dir);
    if (projectsRef.current.some((p) => p.id === id)) return id;
    if (projectsRef.current.length >= MAX_PROJECTS) throw new Error(`Close a project before opening another (${MAX_PROJECTS} open projects).`);
    const project = { id, dir, initialScan: lineage, navigation: {} };
    preferencesLoaded.current = true;
    projectsRef.current = [...projectsRef.current, project];
    setProjects(projectsRef.current);
    return id;
  };
  const openProject = async (dir) => {
    const known = projectsRef.current.find((p) => p.id === projectKey(dir));
    if (known) return activate(known.id);
    const result = await scan(dir);
    if (!canLeave()) return false;
    const id = addProject(result.projectDir, result);
    setActiveId(id);
    setGlobalView(null);
    setRecent((old) => [result.projectDir, ...old.filter((p) => projectKey(p) !== id)].slice(0, 12));
    return true;
  };
  // A name's menu can lead to the naming setting (#221). It only opens it.
  const showNamingSettings = useRef(null);
  showNamingSettings.current = () => {
    if (!canLeave()) return;
    setGlobalView('user');
    setAllSessions(false);
    setTimeout(() => document.getElementById('session-naming')?.scrollIntoView?.({ block: 'nearest' }), 0);
  };
  useEffect(() => {
    const open = () => showNamingSettings.current();
    window.addEventListener('layercake:naming-settings', open);
    return () => window.removeEventListener('layercake:naming-settings', open);
  }, []);
  const openTerminal = (id) => {
    const terminal = terminalRef.current?.find((t) => t.id === id);
    if (!terminal || !canLeave()) return;
    try {
      const projectId = addProject(terminal.cwd);
      setActiveId(projectId);
      setGlobalView(null);
      setAllSessions(false);
      setTerminalRequest({ projectId, id, sequence: Date.now() });
    } catch (err) { setError(err.message); }
  };

  const resumeProject = async (cwd, tool, sessionId, options) => {
    if (launchRef.current) throw new Error('A session is already opening.');
    const origin = activeRef.current;
    const destination = projectKey(cwd);
    launchRef.current = destination;
    setLaunching(destination);
    try {
      const result = await scan(cwd);
      const projectId = addProject(result.projectDir, result);
      const terminal = await startTerminal({ ...options, scanId: result.scanId, tool, resume: sessionId });
      if (terminal.id) {
        updateTerminal(terminal);
        if (activeRef.current === origin && !viewRef.current) openTerminal(terminal.id);
      } else if (activeRef.current === origin && !viewRef.current && canLeave()) {
        setActiveId(projectId);
        setGlobalView(null);
      }
      return terminal;
    } finally { launchRef.current = null; setLaunching(null); }
  };

  const configChanged = useCallback((source, paths) => {
    if (!paths?.length) return;
    // User and ancestor config can be inherited by several open projects.
    setConfigRevisions((old) => Object.fromEntries(projectsRef.current.map((p) => [p.id,
      p.id === source || controls.current.get(p.id)?.affected(paths) === false ? old[p.id] || 0 : (old[p.id] || 0) + 1])));
  }, []);

  const launchState = useCallback((id, busy) => setPendingLaunches((previous) => {
    const next = new Set(previous);
    if (busy) next.add(id); else next.delete(id);
    return next;
  }), []);

  const removeProject = (id) => {
    const next = projectsRef.current.filter((p) => p.id !== id);
    projectsRef.current = next;
    setProjects(next);
    delete navigation.current[id];
    setTerminalRequest((request) => request?.projectId === id ? null : request);
    if (activeRef.current === id) setActiveId(next[0]?.id || null);
    setClosing(null);
  };
  const requestClose = (id) => {
    if (launching || pendingLaunches.size) return;
    const running = terminalRef.current?.filter((t) => t.running && projectKey(t.cwd) === id) || [];
    if (running.length) { setError(null); setClosing(id); }
    else if (controls.current.get(id)?.leave() !== false) removeProject(id);
  };
  const closeProject = async (action) => {
    if (controls.current.get(closing)?.leave() === false) { setClosing(null); return; }
    setCloseBusy(true);
    setError(null);
    try {
      const running = terminalRef.current?.filter((t) => t.running && projectKey(t.cwd) === closing) || [];
      for (const t of running) {
        await terminalAction(t.id, action);
        const deadline = Date.now() + 5000;
        let state;
        do {
          state = (await listTerminals()).find((item) => item.id === t.id);
          if (!state?.running) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        } while (Date.now() < deadline);
        if (state?.running) throw new Error(`${terminalTitle(t)} has not ended yet. The project was kept open.`);
        updateTerminal(state || { ...t, running: false });
      }
      removeProject(closing);
    } catch (err) { setError(err.message); }
    finally { setCloseBusy(false); }
  };

  const running = terminals?.filter((t) => t.running) || [];
  const activeProject = projects.find((p) => p.id === activeId);
  useEffect(() => {
    document.title = globalView === 'user' ? 'User Settings · LayerCake'
      : activeProject ? `${projectName(activeProject.dir)} · ${activeProject.dir} · LayerCake` : 'LayerCake';
  }, [activeProject?.dir, globalView]);

  // Every open project's colour (#245), shared by its tab and its workspace.
  const colors = projectColors(projects);
  return <div className="app">
    <header className="header app-toolbar">
      <div className="brand">Layer<span>Cake</span></div>
      {build && <span className="brand-version" title={build.source ? 'Run from source'
        : build.builtAt ? `Built ${build.builtAt.slice(0, 16).replace('T', ' ')} UTC` : undefined}>
        v{build.version} ({build.source ? 'source' : build.builtAt ? build.builtAt.slice(0, 10) : 'build date unknown'})
      </span>}
      <button className="btn btn-primary" disabled={!ready} onClick={() => setOpening(true)}>+ Open project</button>
      <div className="app-toolbar-spacer" />
      <button className={`btn${allSessions ? ' active' : ''}`} onClick={() => setAllSessions((v) => !v)} aria-expanded={allSessions}>All sessions ({running.length})</button>
      <button className={`btn${globalView === 'user' ? ' active' : ''}`} onClick={() => {
        if (canLeave()) { setGlobalView((v) => v === 'user' ? null : 'user'); setAllSessions(false); }
      }}>User Settings</button>
      <button className={`btn${globalView === 'hud' ? ' active' : ''}`} aria-expanded={globalView === 'hud'} onClick={() => {
        if (canLeave()) { setGlobalView((v) => v === 'hud' ? null : 'hud'); setAllSessions(false); }
      }}>HUD Builder</button>
    </header>
    <ProjectTabs projects={projects} colors={colors} activeId={globalView ? null : activeId} terminals={running}
      onSelect={activate} onClose={requestClose} closingDisabled={Boolean(launching || pendingLaunches.size)} />
    {error && <div className="error-banner" role="alert">{error} <button className="btn btn-small" onClick={() => setError(null)}>Dismiss</button></div>}
    {allSessions && <section className="all-sessions" aria-label="All running sessions">
      {!running.length && <p className="muted">No sessions running. Open a project and choose New session.</p>}
      {[...new Set(running.map((t) => projectKey(t.cwd)))].map((id) => {
        const items = running.filter((t) => projectKey(t.cwd) === id);
        return <section key={id}><h3>{projectName(items[0].cwd)} <code>{items[0].cwd}</code></h3>
          {items.map((t) => <button className="btn" key={t.id} onClick={() => openTerminal(t.id)}>
            {terminalTitle(t)} · {toolLabel(t.tool)} · {t.activity?.inferred ? 'Likely waiting' : ({ waiting: 'Waiting for you', working: 'Working', idle: 'Idle' }[t.activity?.state] || 'Not reporting')}
          </button>)}
        </section>;
      })}
    </section>}
    <HudBuilder active={globalView === 'hud'} />
    {globalView === 'user' && <section className="project-workspace" aria-label="User Settings">
      <div className="project-notice">User settings are shared across projects. Project and managed settings can override these defaults.</div>
      <SessionNaming />
      <ToolUpdates />
      <ToolSelector tool={userTool} onChange={setUserTool} />
      <div className="panes single"><ToolSettings key={userTool} tool={userTool} explorer={userTool === 'codex'}
        navigation={userNavigation} onNavigate={setUserNavigation} claudeFile={userFile} onClaudeFile={setUserFile} /></div>
    </section>}
    {!projects.length && !globalView && <div className="empty-state project-welcome">
      <h1>One workspace for each project</h1><p>Open a folder to inspect its configuration and run Claude Code or Codex sessions.</p>
      <p>Keep several projects open and switch between them while their sessions continue running.</p>
      <button className="btn btn-primary" disabled={!ready} onClick={() => setOpening(true)}>Open project</button>
    </div>}
    {projects.map((project) => <ProjectWorkspace key={project.id} project={project} color={colors.get(project.id)}
      active={!globalView && activeId === project.id} terminals={terminals} terminalRules={terminalRules}
      updateTerminal={updateTerminal} register={register} onNavigate={onNavigate} onOpenTerminal={openTerminal}
      terminalRequest={terminalRequest?.projectId === project.id ? terminalRequest : null}
      onResumeProject={resumeProject} onLaunchState={launchState} onConfigChanged={configChanged} configRevision={configRevisions[project.id] || 0} />)}
    {opening && <OpenProjectDialog recent={recent} onOpen={openProject} onClose={() => setOpening(false)} />}
    {closing && <div className="modal-backdrop"><section className="project-dialog" role="dialog" aria-modal="true" aria-labelledby="close-project-title" onKeyDown={(event) => {
      if (event.key === 'Escape' && !closeBusy) setClosing(null);
      if (event.key === 'Tab') {
        const buttons = [...event.currentTarget.querySelectorAll('button:not(:disabled)')];
        if (event.shiftKey && event.target === buttons[0]) { event.preventDefault(); buttons.at(-1)?.focus(); }
        if (!event.shiftKey && event.target === buttons.at(-1)) { event.preventDefault(); buttons[0]?.focus(); }
      }
    }}>
      <h2 id="close-project-title">Close {projectName(projects.find((p) => p.id === closing)?.dir)}?</h2>
      <p>This project has running sessions. Ending them stops work in progress. Moving them to Windows Terminal ends the embedded processes and resumes their saved chats; a step or prompt in progress is lost.</p>
      <div className="terminal-actions">
        <button autoFocus className="btn" disabled={closeBusy} onClick={() => setClosing(null)}>Keep project open</button>
        <button className="btn" disabled={closeBusy} onClick={() => closeProject('close')}>End sessions and close</button>
        <button className="btn" disabled={closeBusy} onClick={() => closeProject('handoff')}>Move sessions to Windows Terminal and close</button>
      </div>
      {error && <p className="err-item" role="alert">{error}</p>}
    </section></div>}
  </div>;
}
