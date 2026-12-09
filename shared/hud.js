// The builder and Claude's terminal output share this catalog and formatter (#242).
// Layouts contain field IDs, never commands, paths to read, or executable templates.
export const HUD_FIELDS = {
  claude: [
    ['model', 'Model', 'The model selected for this session.'],
    ['effort', 'Effort', 'Session reasoning effort, when the model supports it.'],
    ['context', 'Context used', 'Claude’s reported context percentage.'],
    ['window', 'Context window', 'The model’s context capacity in tokens.'],
    ['five-hour', 'Five-hour usage', 'Used percentage, when your account reports it.'],
    ['weekly', 'Weekly usage', 'Used percentage, when your account reports it.'],
    ['five-hour-reset', 'Five-hour reset', 'Time remaining until the reported limit resets.'],
    ['weekly-reset', 'Weekly reset', 'Time remaining until the reported limit resets.'],
    ['cost', 'Estimated cost', 'Session estimate in USD, not your bill.'],
    ['duration', 'Session duration', 'Running time, including previous resumes.'],
    ['edits', 'Lines changed', 'Reported lines added and removed.'],
    ['cache', 'Cache warmth', 'Whether the main conversation’s prompt cache is warm.'],
    ['cache-hit', 'Cache hit ratio', 'Reported prompt-cache hit percentage.'],
    ['thinking', 'Thinking', 'Whether extended thinking is enabled.'],
    ['project', 'Project', 'The launch folder’s name.'],
    ['worktree', 'Worktree', 'Worktree name, when present.'],
    ['version', 'Claude version', 'The reporting Claude Code version.'],
    ['output-style', 'Output style', 'The session’s output style.'],
  ],
  codex: [
    ['model-with-reasoning', 'Model and effort', 'Codex’s current model and reasoning level.'],
    ['model', 'Model', 'Model name without the reasoning level.'],
    ['reasoning', 'Effort', 'The current reasoning level.'],
    ['context-used', 'Context used', 'Percentage of the context window used.'],
    ['context-remaining', 'Context remaining', 'Percentage of the context window remaining.'],
    ['context-window-size', 'Context window', 'Context capacity in tokens.'],
    ['five-hour-limit', 'Five-hour limit', 'Remaining primary usage allowance, when available.'],
    ['weekly-limit', 'Weekly limit', 'Remaining secondary usage allowance, when available.'],
    ['project-name', 'Project', 'The project name.'],
    ['current-dir', 'Working directory', 'The current folder. Long paths need more space.'],
    ['git-branch', 'Git branch', 'The current branch, when available.'],
    ['thread-name', 'Session name', 'The thread name, when named.'],
    ['run-state', 'Run state', 'Ready, working, or thinking.'],
    ['permissions', 'Permissions', 'The active permissions profile.'],
    ['approval-mode', 'Approval mode', 'The active command approval mode.'],
    ['used-tokens', 'Tokens used', 'Total session tokens, when available.'],
    ['codex-version', 'Codex version', 'The running Codex CLI version.'],
  ],
};

export const HUD_DEFAULTS = {
  claude: { fields: ['model', 'effort', 'context', 'cost', 'five-hour', 'weekly'], rows: 1 },
  codex: { fields: ['model-with-reasoning', 'project-name', 'context-remaining', 'five-hour-limit', 'weekly-limit'], rows: 1 },
};
export const LEGACY_CLAUDE_HUD = { fields: ['brand', 'context', 'cost', 'five-hour', 'weekly', 'cache'], rows: 1 };

export function cleanHudLayout(tool, value) {
  if (!HUD_FIELDS[tool] || !value || !Array.isArray(value.fields)) return null;
  const allowed = new Set(HUD_FIELDS[tool].map(([id]) => id));
  return { fields: [...new Set(value.fields.filter((id) => typeof id === 'string' && allowed.has(id)))],
    rows: tool === 'claude' && value.rows === 2 ? 2 : 1 };
}

export function hudLayout(tool, value) {
  return cleanHudLayout(tool, value) || { ...HUD_DEFAULTS[tool], fields: [...HUD_DEFAULTS[tool].fields] };
}

// No payload text can emit terminal controls. Preserve graphemes for width fitting.
const text = (v) => typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200c\u200e-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, '').slice(0, 240) : '';
const number = (v) => typeof v === 'number' && Number.isFinite(v) ? v : null;
const percent = (v, label) => number(v) === null ? '' : `${label} ${Math.round(v)}%`;
const tokens = (v) => number(v) === null ? '' : v >= 1_000_000 ? `${+(v / 1_000_000).toFixed(1)}M` : `${Math.round(v / 1000)}K`;
function duration(ms) {
  if (number(ms) === null) return '';
  const minutes = Math.max(0, Math.ceil(ms / 60000));
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
}
function reset(at, now) {
  const epoch = number(at) === null ? Date.parse(at) : at * 1000;
  return Number.isFinite(epoch) ? duration(Math.max(0, epoch - now)) : '';
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const graphemes = (value) => [...segmenter.segment(value)].map((part) => part.segment);
function cellWidth(g) {
  if (/^\p{Mark}+$/u.test(g)) return 0;
  if (/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(g)) return 2;
  const c = g.codePointAt(0);
  return c >= 0x1100 && (c <= 0x115f || c === 0x2329 || c === 0x232a ||
    (c >= 0x2e80 && c <= 0xa4cf && c !== 0x303f) || (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe10 && c <= 0xfe6f) ||
    (c >= 0xff01 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || c >= 0x20000) ? 2 : 1;
}
export const hudWidth = (value) => graphemes(value).reduce((n, g) => n + cellWidth(g), 0);
function shorten(value, width) {
  if (hudWidth(value) <= width) return value;
  let result = '';
  for (const g of graphemes(value)) {
    if (hudWidth(result) + cellWidth(g) > width - 1) break;
    result += g;
  }
  return result + '…';
}

export function claudeHudValues(s, now = Date.now()) {
  const fiveReset = reset(s.rate_limits?.five_hour?.resets_at, now);
  const weekReset = reset(s.rate_limits?.seven_day?.resets_at, now);
  const folder = text(s.workspace?.project_dir || s.cwd).replace(/[\\/]+$/, '').split(/[\\/]/).at(-1);
  return {
    brand: 'LayerCake', model: text(s.model?.display_name) || text(s.model?.id),
    effort: text(s.effort?.level) ? `effort ${text(s.effort.level)}` : '',
    context: percent(s.context_window?.used_percentage, 'ctx'), window: tokens(s.context_window?.context_window_size),
    'five-hour': percent(s.rate_limits?.five_hour?.used_percentage, '5h'),
    weekly: percent(s.rate_limits?.seven_day?.used_percentage, '7d'),
    'five-hour-reset': fiveReset ? `5h reset ${fiveReset}` : '', 'weekly-reset': weekReset ? `7d reset ${weekReset}` : '',
    cost: number(s.cost?.total_cost_usd) === null ? '' : `$${s.cost.total_cost_usd.toFixed(2)}`,
    duration: duration(s.cost?.total_duration_ms),
    edits: number(s.cost?.total_lines_added) === null || number(s.cost?.total_lines_removed) === null ? '' : `+${s.cost.total_lines_added}/-${s.cost.total_lines_removed}`,
    cache: typeof s.prompt_cache?.warm === 'boolean' ? `cache ${s.prompt_cache.warm ? 'warm' : 'cold'}` : '',
    'cache-hit': number(s.prompt_cache?.hit_ratio) === null ? '' : percent(s.prompt_cache.hit_ratio * 100, 'cache hit'),
    thinking: typeof s.thinking?.enabled === 'boolean' ? `thinking ${s.thinking.enabled ? 'on' : 'off'}` : '',
    project: folder || '', worktree: text(s.worktree?.name), version: text(s.version), 'output-style': text(s.output_style?.name),
  };
}

export function fitHud(fields, values, { columns = 80, rows = 1, lines = 24 } = {}) {
  const width = Math.max(1, Math.min(500, Number(columns) || 80) - 4);
  const maxRows = rows === 2 && Number(lines) >= 12 ? 2 : 1;
  const parts = fields.map((id) => ({ id, value: values[id] })).filter((item) => item.value);
  const output = [];
  const omitted = [];
  for (const { id, value } of parts) {
    if (!output.length) output.push('');
    const row = output.length - 1;
    const joined = output[row] ? `${output[row]} · ${value}` : value;
    if (hudWidth(joined) <= width) output[row] = joined;
    else if (output[row] && output.length < maxRows) output.push(shorten(value, width));
    else if (!output[row]) output[row] = shorten(value, width);
    else omitted.push(id);
  }
  if (omitted.length && output.length) output[output.length - 1] = shorten(output.at(-1) + ' …', width);
  return { text: output.join('\n'), omitted, width };
}

export function formatClaudeHud(s, layout, dimensions) {
  return fitHud(layout.fields, claudeHudValues(s), { ...dimensions, rows: layout.rows });
}

export const CLAUDE_HUD_SAMPLE = {
  model: { display_name: 'Opus 5.5', id: 'claude-opus-sample' }, effort: { level: 'high' },
  context_window: { used_percentage: 42, context_window_size: 1000000 },
  cost: { total_cost_usd: 1.23, total_duration_ms: 4500000, total_lines_added: 128, total_lines_removed: 34 },
  rate_limits: { five_hour: { used_percentage: 12 }, seven_day: { used_percentage: 36 } },
  prompt_cache: { warm: true, hit_ratio: 0.87 }, thinking: { enabled: true },
  workspace: { project_dir: '/projects/my-app' }, worktree: { name: 'feature-hud' }, version: '2.1.x', output_style: { name: 'default' },
};

export const CODEX_HUD_SAMPLE = {
  'model-with-reasoning': 'gpt-6.2-sol high', model: 'gpt-6.2-sol', reasoning: 'high',
  'context-used': '42% used', 'context-remaining': '58% left', 'context-window-size': '400K',
  'five-hour-limit': '5h 88% left', 'weekly-limit': 'weekly 64% left', 'project-name': 'my-app',
  'current-dir': '/projects/my-app', 'git-branch': 'feature/hud', 'thread-name': 'Build the HUD',
  'run-state': 'Ready', permissions: 'Workspace write', 'approval-mode': 'on-request', 'used-tokens': '168K tokens', 'codex-version': '0.x',
};
