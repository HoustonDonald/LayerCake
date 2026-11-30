# Automatic session names

Design accepted by the owner, 2026-11-19 ("Sounds like a good design"). Tracking: [#221](https://github.com/HoustonDonald/LayerCake/issues/221). Related: #207 session identity and #219 session history. This document specifies behavior and records the design; what is built, and its limits, is described in [reference.md, Session names](reference.md#session-names). Implemented 2026-11-28 and tested against fixtures with a stand-in model. The usage calibration the design asks for before release was run the same day on made-up conversations; its figures, and what it showed about the per-call limits (the budget is not a hard ceiling), are in the reference.

Owner acceptance is [recorded in #221](https://github.com/HoustonDonald/LayerCake/issues/221#issuecomment-7026145950). The previously pending tracker update was posted after GitHub CLI access was restored.

## Product decision

Use a short description of the **current substantial task**. Keep it stable through questions, tool calls, verification and continuation prompts. Replace it when the user moves to a different goal. Leave the whole-session recap in session details, where there is room for it.

The owner requested useful AI-updated names and asked whether they should describe the latest task or the whole session. The current-task choice, timing, controls and limits below are design recommendations.

| Conversation | Displayed name |
| --- | --- |
| New session, no task yet | New Claude session |
| "Fix the terminal focus after switching tabs" | Fix terminal focus |
| "Resume", "continue", "yes", "run the checks" | Fix terminal focus |
| "Now design automatic session names" | Design session names |
| Later: "resume" in that same session | Design session names |
| User renames it "Release preparation" | Release preparation, until the user restores automatic naming |

Names describe intent, not unverified success: "Fix terminal focus", rather than "Terminal focus fixed". Prefer 3 to 6 words, aim for 40 characters, and enforce a maximum of 48 characters for generated names. Put the distinguishing subject early. Avoid generic names such as "Development session", leading "Resume", incidental commands and lists of everything discussed. An issue number may help when it is part of the task. Provider, project and state already have their own UI cues and do not need repeating in the name.

## User experience

- The same resolved name appears in the session tab, terminal header, All sessions menu, History, close chooser and Castle session identity. Narrow surfaces ellipsize it; hover and accessible text expose the full name.
- Existing Rename becomes available on both open and saved sessions. Saving a name pins it. Show "Your name" in details; automatic titles show "AI name" and the update time. Keep that metadata out of the compact tab.
- The name menu offers **Rename**, **Keep this name** for an automatic title, and **Use automatic name** for a pinned title. Restoring automatic naming requires the feature to be enabled; otherwise link to its setting. It does not itself enable spending.
- A rename changes text in place. It does not move the tab, reorder History, change its color, steal focus, alter selection or affect its Working/Waiting state. No rename toasts or animation.
- A generated name persists across restart, resume and moving the same chat to another terminal. A new chat gets its own name. Keep the last valid name when the transcript disappears; do not imply the chat can still be resumed.
- Turning the feature off stops future jobs and keeps existing names. Existing sessions are eligible only when new conversation work happens. Opening History never starts paid naming or a bulk backfill.

## When a name changes

1. **First useful task:** once a real session ID is available and the first substantive turn completes, request the first short name. Until it arrives, use a useful existing provider title or a clipped substantive prompt. With no task evidence, use "New Claude session" or "New Codex session". Do not generate or apply automatic renames during a streaming reply.
2. **Later work:** after a completed assistant turn, consider the new user request and visible reply together with the existing title and recent task context. The naming model can return KEEP or a replacement. Change only for a different substantial goal or a materially misleading old name. A new tool call, test run, status question or correction within the same task is insufficient.
3. **Continuations:** standalone "resume", "continue", approvals and navigation commands do not independently trigger a naming call. They retain the previous name. For an unnamed resumed chat, use earlier conversation context if available; otherwise keep the neutral fallback until a task becomes clear. "Resume the migration, then fix login" still contains a real request and must not be discarded by a keyword filter.
4. **Bounded frequency:** generate the first name promptly; subsequent automatic attempts are at least 10 minutes apart per session. Coalesce intervening work into the latest eligible completed turn. If a goal changes during that interval, consider it at the next eligible turn. Do not run on an idle timer or just because the session exits.

The previous title is context, not evidence that its task is still active. In a session with several unrelated tasks, prefer the latest substantive goal. A brief detour does not erase the main task. This judgment needs realistic conversation fixtures, including terse substantive prompts; a word blacklist alone is inadequate.

## AI usage and provider coverage

Default the new setting **Automatically name sessions** to off. Enabling it once authorizes future naming within a finite daily invocation allowance. Propose 20 attempts per day across the app, including failed attempts, with a small hard spending ceiling per call. Show those limits, which provider generates names, what conversation text it receives and that naming uses the provider's allowance or billing. Calibrate and display a usage estimate before release rather than promising an unmeasured price. There is no confirmation on each rename.

The smallest initial implementation reuses the stripped-down Claude generation path. Claude Code sessions can use it directly. Include a separate, initially unchecked choice **Also name Codex sessions using Claude**, explicitly disclosing that bounded Codex conversation excerpts go to Anthropic. Codex sessions without that choice still receive the shared display-name behavior using manual names, provider names and substantive prompt fallbacks. Do not silently send their conversation to another provider or pretend a preview contains the full task.

Use a bounded input: existing title, a short original goal and the latest few user prompts and visible replies, within an implementation-defined token limit validated against the selected model. Exclude tools, terminal output, configuration attachments and unrelated sessions. Treat conversation text as data, with no tool access. Validate one plain title or KEEP; reject controls, malformed/oversized output and instruction-like responses. Never execute generated text.

Reuse the usage ledger with a distinct naming feature. Permit one naming request at a time across the app, deduplicate unchanged input, and bound timeout, input, output and each run's spend. Reserve each attempt durably before dispatch so concurrent requests or restarts cannot reset the daily allowance. Failed and interrupted attempts count too. Pause when the allowance or authentication is unavailable. Failures keep the prior name and appear in settings/usage; no repeated background retry of the same input. Turning the feature off cancels pending work and discards an in-flight result; already incurred usage remains recorded. No session is blocked on naming.

Automatic calls deliberately change the current no-automatic-usage promise. Implementation must update CLAUDE.md, README.md, docs/reference.md and the usage UI together. This design does not authorize paid calls now. A second naming backend and automatic historical renaming are deferred.

## Implementation boundaries and ripple

Current evidence is source inspection: terminal labels store a title without provenance; Claude cards prefer custom title, provider AI title, then first prompt; Codex thread views prefer a local label, then provider name. Open tabs fall back to provider plus short ID. Existing Castle code can describe a terminal title as user supplied. These are different consumers of session identity and must share resolution and provenance.

- Extend LayerCake-owned name metadata keyed by **provider plus session ID**, independent of terminal ID. Preserve existing saved labels as manual/pinned during migration. Keep user-defined provider titles protected where their provenance is available; when provenance is unknown, preserve the existing provider title unless the user chooses automatic naming for that session.
- Resolve display names in one shared policy: pinned user name, accepted LayerCake AI name, useful provider title, substantive prompt fallback, neutral label. Preserve original provider titles and conversation data. Source titles such as "resume" are not useful fallbacks.
- Persist manual and automatic names separately, with name mode, source, update time and generation revision. Retain the existing 80-character allowance for manual names. Before applying a result, recheck the session, mode, enablement and input revision. A manual rename, disable action, session switch or newer task invalidates stale output. A result that returns during a new streaming reply is deferred until a completed boundary and revalidated. Existing persistence must survive write failure without publishing an unsaved rename as durable.
- Rebind by actual chat identity on `/clear` and `/resume`; never copy the previous chat's generated name or pinned state just because the terminal is reused. Concurrent Claude and Codex IDs cannot overwrite each other.
- Claude uses the existing normalized transcript reader. Codex needs a bounded reader of supported thread conversation items; current list metadata/preview alone is insufficient for reliable continuation and task-change detection. Validate that adapter separately; when content is unavailable, retain the name and report the coverage limit.
- Keep writes in the existing LayerCake app-data/atomic-write path. Do not edit provider transcript files, rename native provider sessions, inject prompts into the live agent or change launch/resume identity. Naming requests share existing model-call limits and yield to explicitly requested summaries.

## Acceptance before implementation is called complete

Use synthetic conversations and a stub naming process for repeatable verification without paid usage. Exercise the actual browser and rebuilt executable for the visible behavior.

- First prompt "resume" followed by available earlier task context produces a useful task name; without context it stays neutral. Repeated continuation prompts cause no calls or title churn.
- A long task retains its name through questions, tests and corrections. A genuine new goal updates at the next eligible boundary. A terse real task is recognized. Generated names do not claim completion.
- Slow generation followed by manual rename, disablement, a new user goal, `/clear` or `/resume` cannot overwrite the user's choice or another chat's name. Provider titles with unknown ownership are preserved until an explicit session choice.
- The same name and accurate source appear across tabs, headers, history, menus, chooser and Castle. Several similarly named sessions remain distinguishable using their existing provider/project/color/ID cues. Restart/resume restores the name; pinned migration remains pinned. Changing it preserves focus, order, color, project, selected session and activity state.
- Disabled mode, History browsing and excluded Codex sessions spend nothing. Budget exhaustion, unknown usage, concurrent sessions, invalid output, auth failure, cancellation and persistence failure retain a usable name. Cross-provider excerpts are sent only after the corresponding opt-in.
- Verify Codex conversation extraction at its actual supported interface, narrow tab readability and full accessible names. Run the required server smoke checks for implementation changes and launch the packaged app for its UI checks. A design/source review alone proves none of these runtime outcomes.

## Design review record

A fresh-context grey-beard review examined the raw owner request and current source in before-building mode. Its advice supports task-based names, completed-turn boundaries, manual pinning, shared resolution/provenance, bounded usage and explicit disclosure for cross-provider excerpts. This design incorporates those recommendations. Codex conversation extraction and actual naming quality remain implementation verification, not established capabilities. Neither this design task nor its review ran the UI or spent provider usage. Implementation remains open in #221.
