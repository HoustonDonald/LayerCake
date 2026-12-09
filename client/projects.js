// A workspace is an exact working folder, not a repository root. Folding case
// on Windows keeps alternate spellings together without merging worktrees.
export const MAX_PROJECTS = 32;
export function projectKey(dir) {
  const normalized = String(dir || '').replace(/\\/g, '/');
  const value = normalized.replace(/\/+$/, '') || (normalized.startsWith('/') ? '/' : '');
  return /^[a-z]:/i.test(value) || value.startsWith('//') ? value.toLowerCase() : value;
}
// One colour per project (#245), so the project registers without reading.
// Each starts from a hash of its folder, so it keeps its colour from run to
// run. A hash alone collided on two of four real open projects, so open
// projects take turns in tab order, and one whose colour an earlier tab
// already holds takes the next free one. A colour can therefore change when
// an earlier tab that shared its hash closes. Past eight projects colours
// repeat. The palette stays clear of the state colours: waiting amber,
// working green and error red.
export const PROJECT_COLORS = ['#1f6feb', '#8250df', '#0a7f7a', '#c2338f', '#0a9cbd', '#24398a', '#e0677f', '#9c4f2a'];
function colorSlot(dir) {
  let hash = 0x811c9dc5; // FNV-1a, 32-bit
  for (const ch of projectKey(dir)) hash = Math.imul(hash ^ ch.codePointAt(0), 0x01000193) >>> 0;
  return hash % PROJECT_COLORS.length;
}
/** Map of project id to colour, for the open projects in tab order. */
export function projectColors(projects) {
  const taken = new Set();
  const colors = new Map();
  for (const p of projects) {
    let slot = colorSlot(p.dir);
    for (let i = 0; i < PROJECT_COLORS.length && taken.has(slot); i++) slot = (slot + 1) % PROJECT_COLORS.length;
    if (taken.size === PROJECT_COLORS.length) taken.clear();
    taken.add(slot);
    colors.set(p.id, PROJECT_COLORS[slot]);
  }
  return colors;
}
export function projectName(dir) {
  return String(dir || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || dir || 'Project';
}
export function projectLabel(dir, projects) {
  const name = projectName(dir);
  return projects.filter((p) => projectName(p.dir).toLowerCase() === name.toLowerCase()).length > 1 ? dir : name;
}
export function restoreProjects(prefs) {
  const saved = Array.isArray(prefs.openProjects) ? prefs.openProjects : prefs.lastDir ? [{ dir: prefs.lastDir }] : [];
  const byId = new Map();
  for (const value of saved.slice(0, MAX_PROJECTS)) {
    if (!value || typeof value.dir !== 'string' || !value.dir.trim()) continue;
    const id = projectKey(value.dir);
    if (!byId.has(id)) byId.set(id, { id, dir: value.dir, navigation: value.navigation || {} });
  }
  const projects = [...byId.values()];
  const wanted = projectKey(prefs.activeProject || prefs.lastDir);
  return { projects, activeId: byId.has(wanted) ? wanted : projects[0]?.id || null };
}
