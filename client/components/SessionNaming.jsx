import React, { useCallback, useEffect, useState } from 'react';

import { getNaming, savePrefs } from '../api.js';

const count = (n) => Number(n).toLocaleString('en-US');

/**
 * The one choice that lets LayerCake use Claude without a click each time
 * (#221), so it says what is sent, to whom, what it can use and why it is not
 * naming. The figures come from the server, which enforces them.
 */
export default function SessionNaming() {
  const [data, setData] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const refresh = useCallback(() => getNaming().then((next) => { setData(next); setError(null); }).catch((err) => setError(err.message)), []);
  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [refresh]);

  async function change(patch) {
    setSaving(true);
    try {
      await savePrefs(patch);
      await refresh();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="tool-updates session-naming" id="session-naming" aria-labelledby="session-naming-title">
      <h2 id="session-naming-title">Session names</h2>
      <p className="muted">
        LayerCake can ask Claude for a short name for each session&apos;s current task, and change it when the task changes.
        <strong> This uses your Claude plan or API billing, without asking again for each name.</strong> It is off until you turn it on.
      </p>
      {error && <p className="err-item" role="alert">{error}</p>}
      {!data && !error && <p className="muted">Reading naming settings…</p>}
      {data && (
        <div className="tool-update-options">
          <div className="tool-update-option">
            <label><input type="checkbox" id="auto-name" checked={data.enabled} disabled={saving}
              onChange={(e) => change({ autoName: e.target.checked })} /> Automatically name sessions</label>
            <label><input type="checkbox" id="auto-name-codex" checked={data.codex} disabled={saving || !data.enabled}
              onChange={(e) => change({ autoNameCodex: e.target.checked })} /> Also name Codex sessions using Claude</label>
            <p className="muted">
              The second choice sends excerpts of your <strong>Codex</strong> conversations to <strong>Anthropic</strong>.
              Without it, Codex sessions keep your names, Codex&apos;s own names or their first prompt.
            </p>
            <p className="muted">
              A Codex session that already has a Codex name keeps it, since Codex does not record who chose it. Many saved Codex
              chats already have one. Choose &quot;Use automatic name&quot; on a session to let LayerCake name it.
            </p>
            <div className="tool-update-result" role="status" aria-live="polite">
              {data.enabled && <strong>{data.paused ? 'Paused' : data.running ? 'Naming a session…' : 'On'}</strong>}
              {!data.enabled && <strong>Off</strong>}
              {data.usedToday != null && <span> · {data.usedToday} of {data.limit} attempts used today</span>}
              {data.usageError && <div className="err-item">Naming is stopped: {data.usageError}</div>}
              {data.paused && <div className="err-item">{data.paused.reason} To try again, turn automatic naming off and on.</div>}
              {!data.paused && data.lastProblem && <div>{data.lastProblem.message}</div>}
            </div>
          </div>
        </div>
      )}
      {data && (
        <details>
          <summary>What is sent, when, and its limits</summary>
          <ul className="muted">
            <li>Sent to Anthropic, through your installed Claude Code: the current name, the first task (up to {count(data.input.goal)} characters),
              and the latest {data.input.exchanges} requests with their replies (up to {count(data.input.prompt)} and {count(data.input.reply)} characters
              each), plus the last exchange if it only said to continue. At most {count(data.provider.maxInputChars)} characters. Tool calls,
              command output and configuration files are not sent. Text you pasted into a prompt is part of that prompt.</li>
            <li>Asked only after a completed reply in a session LayerCake started, and only when there is a new request: not for
              &quot;resume&quot; or &quot;yes&quot;, not from opening History, and never for old sessions on their own. A Codex session also needs
              &quot;Share Codex activity&quot;. A name you chose is never replaced.</li>
            <li>At most {data.limit} attempts a day across LayerCake, failed ones included, one at a time, and at most one per session every
              {' '}{data.intervalMinutes} minutes.</li>
            <li>Each call uses the &quot;{data.provider.model}&quot; model, with at most {count(data.provider.maxOutputTokens)} output
              tokens a reply (Claude Code asks again if a reply is cut off there) and a budget of ${data.provider.budgetUSD}, which
              Claude Code checks after a reply, so it stops further spending rather than capping the first.</li>
            <li>Measured {data.calibration.on} on {data.calibration.calls} calls with made-up conversations
              ({data.calibration.model}, Claude Code {data.calibration.claudeCode}): ${data.calibration.minUSD} to
              ${data.calibration.maxUSD} each at list price, so {data.limit} at the highest of these come to about
              ${(data.calibration.maxUSD * data.limit).toFixed(3)} a day. On a subscription this draws on your plan limits. Your model
              and prices can differ; the usage line under Sessions shows what Claude Code reports for your attempts.</li>
          </ul>
        </details>
      )}
    </section>
  );
}
