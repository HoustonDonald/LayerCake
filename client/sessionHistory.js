/** One timeline for the loaded history, with the same timestamp used to sort and display. */
export function sessionHistory(list, codex, filter = 'all') {
  const rows = [];
  const add = (session, tool, kind) => {
    const value = tool === 'codex' ? session.updatedAt : session.lastAt;
    // Codex App Server thread timestamps are Unix seconds; Claude cards use ISO strings.
    const ms = typeof value === 'number' && tool === 'codex' ? value * 1000 : Date.parse(value || '');
    const valid = Number.isFinite(ms) && Number.isFinite(new Date(ms).getTime());
    rows.push({ ...session, tool, kind, lastAt: valid ? new Date(ms).toISOString() : null });
  };
  if (filter !== 'codex') {
    for (const kind of ['session', 'expired', 'promptOnly']) {
      const items = kind === 'session' ? list?.sessions : kind === 'expired' ? list?.expired : list?.promptOnly;
      for (const session of items || []) add(session, 'claude', kind);
    }
  }
  if (filter !== 'claude') for (const session of codex?.sessions || []) add(session, 'codex', 'codex');
  const time = (row) => row.lastAt === null ? -Infinity : Date.parse(row.lastAt);
  return rows.sort((a, b) => time(b) - time(a)
    || a.tool.localeCompare(b.tool) || a.sessionId.localeCompare(b.sessionId));
}
