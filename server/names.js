/**
 * What a session is called, and who said so (#221, #223). Every surface (tab,
 * header, menus, History, close chooser, Castle, CLI) resolves a name here, so
 * they cannot disagree. Design: docs/session-naming-design.md.
 *
 * A name belongs to a CHAT (provider plus session id), never to a terminal: a
 * terminal carries several chats over its life (/clear, /resume).
 *
 * This module spends nothing and calls no model. naming.js decides when to ask
 * for an AI name, and summaries.js is the only module that asks.
 *
 * Order, first match wins:
 *   1. a name the user pinned in LayerCake
 *   2. a title that is the user's, or may be: Claude Code's /rename, or a Codex
 *      thread name (its origin is not recorded, so it is preserved). Skipped
 *      once the user chooses "Use automatic name" for that chat.
 *   3. LayerCake's AI name
 *   4. Claude Code's own generated title
 *   5. the first prompt that states a task
 *   6. "New Claude session" or "New Codex session"
 *
 * The record is kept where the manual label always was,
 * terminal-labels/<tool>/<id>.json, and still carries `title`: a LayerCake from
 * before this change reads that field alone. A record without `mode` is such a
 * label, written by one, and is a pinned name.
 */

import { readNameFile, writeNameFile } from './appdata.js';

export const MANUAL_MAX = 80;
export const GENERATED_MAX = 48;
const FALLBACK_MAX = 90;

const CONTROL_RE = /[\x00-\x1f\x7f-\x9f]/;

export function neutralName(tool) {
  return tool === 'codex' ? 'New Codex session' : 'New Claude session';
}

/**
 * A message that only moves the current task along. The WHOLE message must be
 * one of these: "Resume the migration, then fix login" states a task and must
 * not match. Anything else, however short ("fix login"), is a task; whether it
 * is a NEW task is the naming model's judgement, not a word list's.
 */
const MOVE = '(?:resume|continue|proceed|go|go ahead|go on|keep going|carry on|do it|do that|yes|y|yep|yeah|no|n|nope|ok|okay|k|sure|approved|approve|lgtm|looks good|sounds good|good|great|thanks|thank you|next|retry|try again|again|status|any update|any updates|done|run (?:the )?(?:checks|tests|build)|\\d{1,2})';
const CONTINUATION_RE = new RegExp(`^(?:please )?${MOVE}(?: (?:and )?(?:please )?${MOVE})*(?: please)?$`);

export function isContinuation(text) {
  const words = String(text || '').toLowerCase().replace(/[.,!?;:()"'-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return words === '' || CONTINUATION_RE.test(words);
}

function oneLine(text, max) {
  if (typeof text !== 'string') return null;
  const line = text.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!line) return null;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A provider's title worth showing, or null: "resume" names nothing. */
export function usefulTitle(text) {
  const line = oneLine(text, FALLBACK_MAX);
  return line && !isContinuation(line) ? line : null;
}

/** True for a turn whose prompt states something to do. `turns` are transcript.js's. */
export function isTaskTurn(turn) {
  return turn?.kind === 'prompt' && Boolean(String(turn.text || '').trim()) && !isContinuation(turn.text);
}

/** The first prompt that states a task, as one clipped line, or null. */
export function firstTask(turns) {
  return usefulTitle(turns?.find(isTaskTurn)?.text);
}

/** What a transcript model offers resolveName. */
export function transcriptSource(model) {
  return model ? { providerCustom: model.customTitle, providerTitle: model.aiTitle, prompt: firstTask(model.turns) } : {};
}

export function isValidManual(title) {
  return typeof title === 'string' && Boolean(title.trim()) && title.length <= MANUAL_MAX && !CONTROL_RE.test(title);
}

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const text = (v) => (typeof v === 'string' ? v : null);

function emptyRecord() {
  return { mode: null, manual: null, auto: null, attempt: null, rev: 0 };
}

/** A stored value as a record, or null. Every field is checked: the file is plain JSON anyone can edit. */
export function normalizeRecord(raw) {
  if (!isObject(raw)) return null;
  if (!Object.hasOwn(raw, 'mode')) {
    return isValidManual(raw.title) ? { ...emptyRecord(), mode: 'manual', manual: { title: raw.title, at: null } } : null;
  }
  const manual = isObject(raw.manual) && isValidManual(raw.manual.title) ? { title: raw.manual.title, at: text(raw.manual.at) } : null;
  const auto = isObject(raw.auto) && isValidManual(raw.auto.title) && raw.auto.title.length <= GENERATED_MAX
    ? { title: raw.auto.title, at: text(raw.auto.at), model: text(raw.auto.model) }
    : null;
  const attempt = isObject(raw.attempt) && typeof raw.attempt.at === 'string' ? { at: raw.attempt.at, promptKey: text(raw.attempt.promptKey) } : null;
  let mode = raw.mode === 'manual' || raw.mode === 'auto' ? raw.mode : null;
  if (mode === 'manual' && !manual) mode = null;
  return { mode, manual, auto, attempt, rev: Number.isInteger(raw.rev) ? raw.rev : 0 };
}

/** The record as stored, with `title` for a LayerCake that reads only that. */
function stored(record) {
  const title = record.mode === 'manual' ? record.manual.title : record.auto?.title;
  return title ? { title, ...record } : { ...record };
}

/** The stored record for display, or null. An unreadable one shows as none. */
export async function readName(tool, sessionId) {
  const result = await readNameFile(tool, sessionId).catch(() => null);
  return normalizeRecord(result?.value);
}

const queues = new Map();

/**
 * Read, change and write one chat's record, one change at a time. `change` gets
 * the current record and returns the next one, or null to leave it alone.
 * Resolves with what is on disk afterwards. A record that exists and cannot be
 * read is never written over: it may hold a pinned name.
 */
export function updateName(tool, sessionId, change) {
  const key = `${tool}:${sessionId}`;
  const run = (queues.get(key) || Promise.resolve()).then(async () => {
    const result = await readNameFile(tool, sessionId);
    if (result.error) {
      throw Object.assign(new Error(`The saved name could not be read (${result.error}); it was left as it is.`), { status: 500, code: 'ENAMEREAD' });
    }
    const current = normalizeRecord(result.value) || emptyRecord();
    const next = change(current);
    if (!next) return current;
    await writeNameFile(tool, sessionId, stored(next));
    return next;
  });
  const settled = run.catch(() => {});
  queues.set(key, settled);
  settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return run;
}

/** Pins a name the user typed, or one they chose to keep. */
export function setManualName(tool, sessionId, title) {
  const at = new Date().toISOString();
  return updateName(tool, sessionId, (r) => ({ ...r, mode: 'manual', manual: { title: title.trim(), at }, rev: r.rev + 1 }));
}

/**
 * "Use automatic name": the user's explicit choice for this chat, which also
 * releases a provider title that was being preserved. The last attempt's time
 * stays (the spacing between calls still holds); the prompt it was for does
 * not, so the next completed turn may name the chat again.
 */
export function chooseAutomaticName(tool, sessionId) {
  return updateName(tool, sessionId, (r) => ({
    ...r,
    mode: 'auto',
    manual: null,
    attempt: r.attempt ? { at: r.attempt.at, promptKey: null } : null,
    rev: r.rev + 1,
  }));
}

/** True while a name the user chose, or may have chosen, must not be replaced. */
export function isProtected(record, source = {}) {
  if (record?.mode === 'manual') return true;
  if (record?.mode === 'auto') return false;
  return Boolean(usefulTitle(source.providerCustom) || usefulTitle(source.providerName));
}

/**
 * The name to show: { title, source, mode, at }. `source` is one of
 * you, custom, provider, auto, ai, first-prompt, neutral. `from` carries what
 * the provider knows: providerCustom (Claude Code /rename), providerName (a
 * Codex thread name), providerTitle (Claude Code's generated title) and prompt.
 */
export function resolveName(tool, record, from = {}) {
  const mode = record?.mode || null;
  const named = (title, source, at = null) => ({ title, source, mode, at });
  if (mode === 'manual') return named(record.manual.title, 'you', record.manual.at);
  const custom = usefulTitle(from.providerCustom);
  const provider = usefulTitle(from.providerName);
  if (mode !== 'auto') {
    if (custom) return named(custom, 'custom');
    if (provider) return named(provider, 'provider');
  }
  if (record?.auto) return named(record.auto.title, 'auto', record.auto.at);
  const generated = usefulTitle(from.providerTitle);
  if (generated) return named(generated, 'ai');
  if (custom) return named(custom, 'custom');
  if (provider) return named(provider, 'provider');
  const prompt = usefulTitle(from.prompt);
  if (prompt) return named(prompt, 'first-prompt');
  return named(neutralName(tool), 'neutral');
}

/**
 * A session card (summaries.js) with LayerCake's own record applied to its
 * title. A card kept from before this change lacks the provider fields, so only
 * a name LayerCake holds replaces its stored title.
 */
export function applyName(card, record) {
  if (Object.hasOwn(card, 'firstTask')) {
    const name = resolveName('claude', record, { providerCustom: card.customTitle, providerTitle: card.aiTitle, prompt: card.firstTask });
    return Object.assign(card, { title: name.title, titleSource: name.source, nameAt: name.at });
  }
  if (record?.mode === 'manual') return Object.assign(card, { title: record.manual.title, titleSource: 'you', nameAt: record.manual.at });
  if (record?.auto && (record.mode === 'auto' || card.titleSource !== 'custom')) {
    return Object.assign(card, { title: record.auto.title, titleSource: 'auto', nameAt: record.auto.at });
  }
  return card;
}
