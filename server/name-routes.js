/**
 * POST /api/session-name/:tool/:id: rename a chat, or hand its name back to
 * automatic naming (#221). It works for a saved chat as well as an open one.
 *
 * The id must be one LayerCake already knows, the way every session route takes
 * ids from discovery: a transcript, a kept card, a prompt in history, an open
 * or recently exited terminal, a Codex chat this run has listed, or a saved
 * name. Nothing here takes a path, and the only file written is that chat's
 * record in LayerCake's own data folder.
 */

import { readCards } from './appdata.js';
import { knownCodexSession } from './codex.js';
import { readHistory } from './history.js';
import { chooseAutomaticName, isValidManual, readName, setManualName } from './names.js';
import { SESSION_ID_RE, discoverSessions } from './sessions.js';
import { listTerminals } from './terminal.js';

function problem(message, status, code) {
  return Object.assign(new Error(message), { status, code });
}

async function isKnown(tool, id) {
  if (listTerminals().some((t) => t.tool === tool && t.sessionId === id)) return true;
  if (await readName(tool, id)) return true;
  if (tool === 'codex') return knownCodexSession(id);
  if ((await discoverSessions()).has(id) || (await discoverSessions({ force: true })).has(id)) return true;
  if ((await readCards().catch(() => new Map())).has(id)) return true;
  return (await readHistory()).some((h) => h.sessionId === id);
}

export function registerNameRoutes(app, { naming, showName }) {
  app.post('/api/session-name/:tool/:id', async (req, res) => {
    try {
      const { tool, id } = req.params;
      if ((tool !== 'claude' && tool !== 'codex') || !SESSION_ID_RE.test(id)) throw problem('Not a session.', 400, 'EBADREQUEST');
      const { action, title } = req.body || {};
      if (action !== 'rename' && action !== 'auto') throw problem('Choose rename or automatic.', 400, 'EBADREQUEST');
      if (action === 'rename' && !isValidManual(title)) throw problem('Use a task name from 1 to 80 characters.', 400, 'EBADTITLE');
      if (!(await isKnown(tool, id))) throw problem('Unknown session.', 404, 'ENOSESSION');
      if (action === 'auto') {
        // Choosing it does not turn naming on: that is a separate choice, since it spends.
        const status = await naming.status();
        if (!(tool === 'codex' ? status.codex : status.enabled)) {
          throw problem(tool === 'codex'
            ? 'Automatic naming of Codex sessions is off. Turn it on in User Settings first.'
            : 'Automatic naming is off. Turn it on in User Settings first.', 409, 'ENAMINGOFF');
        }
        await chooseAutomaticName(tool, id);
      } else {
        await setManualName(tool, id, title);
      }
      await showName(tool, id);
      const record = await readName(tool, id);
      res.json({ tool, sessionId: id, mode: record?.mode || null, auto: record?.auto || null });
    } catch (err) {
      res.status(err.status || 500).json({ message: err.message, code: err.code || null });
    }
  });
}
