// Provider operations and updates exclude one another within this LayerCake process (#225).
const uses = new Map();
const updating = new Set();

export function acquireToolUse(tool) {
  if (updating.has(tool)) throw Object.assign(new Error(`${tool === 'claude' ? 'Claude Code' : 'Codex'} is updating. Try again when the update finishes.`), { status: 409, code: 'ETOOLUPDATING' });
  uses.set(tool, (uses.get(tool) || 0) + 1);
  let released = false;
  return () => { if (!released) { released = true; uses.set(tool, Math.max(0, (uses.get(tool) || 0) - 1)); } };
}

export function beginToolUpdate(tool) {
  if (updating.has(tool) || uses.get(tool)) return null;
  updating.add(tool);
  return () => updating.delete(tool);
}
