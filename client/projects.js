// A workspace is an exact working folder, not a repository root. Folding case
// on Windows keeps alternate spellings together without merging worktrees.
export const MAX_PROJECTS = 32;
export function projectKey(dir) {
  const normalized = String(dir || '').replace(/\\/g, '/');
  const value = normalized.replace(/\/+$/, '') || (normalized.startsWith('/') ? '/' : '');
  return /^[a-z]:/i.test(value) || value.startsWith('//') ? value.toLowerCase() : value;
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
