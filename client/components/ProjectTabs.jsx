import React from 'react';
import { projectKey, projectLabel } from '../projects.js';

export default function ProjectTabs({ projects, colors, activeId, terminals, onSelect, onClose, closingDisabled }) {
  const move = (event, index) => {
    let next;
    if (event.key === 'ArrowRight') next = (index + 1) % projects.length;
    if (event.key === 'ArrowLeft') next = (index - 1 + projects.length) % projects.length;
    if (event.key === 'Home') next = 0;
    if (event.key === 'End') next = projects.length - 1;
    if (next == null) return;
    event.preventDefault();
    event.currentTarget.parentElement.parentElement.querySelectorAll('[role="tab"]')[next]?.focus();
    onSelect(projects[next].id);
  };
  return <div className="project-navigation"><nav className="project-tabs" role="tablist" aria-label="Open projects">
    {projects.map((p, index) => {
      const sessions = terminals.filter((t) => projectKey(t.cwd) === p.id);
      const waiting = sessions.filter((t) => t.activity?.state === 'waiting').length;
      return <div key={p.id} className={`project-tab${p.id === activeId ? ' selected' : ''}`} style={{ '--project': colors?.get(p.id) }}>
        <button role="tab" aria-selected={p.id === activeId} title={`${p.dir}\n${p.id !== activeId ? 'Configuration monitoring paused. Sessions keep running.' : 'Active project'}`}
          onKeyDown={(event) => move(event, index)} onClick={() => onSelect(p.id)}>
          <strong>{projectLabel(p.dir, projects)}</strong>
          {sessions.length > 0 && <span className={waiting ? 'project-waiting' : 'muted'}>{waiting ? `${waiting} waiting` : `${sessions.length} session${sessions.length === 1 ? '' : 's'}`}</span>}
        </button>
        <button className="project-close" disabled={closingDisabled} aria-label={`Close project ${p.dir}`} title="Close project" onClick={() => onClose(p.id)}>×</button>
      </div>;
    })}
  </nav>{projects.length > 5 && <select className="project-switcher" aria-label="Switch project" value={activeId || ''} onChange={(event) => onSelect(event.target.value)}>
    <option value="" disabled>Choose project</option>
    {projects.map((p) => <option key={p.id} value={p.id}>{p.dir}</option>)}
  </select>}</div>;
}
