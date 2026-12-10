# LayerCake 1.5.0 release notes

Changes since [1.1.0](https://github.com/HoustonDonald/LayerCake/releases/tag/v1.1.0). [Download LayerCake 1.5.0](https://github.com/HoustonDonald/LayerCake/releases/tag/v1.5.0#user-content-downloads).

LayerCake has grown from a Claude Code configuration explorer into a workspace for Claude Code and Codex. Open several projects, run sessions inside LayerCake, and see which project and task each session belongs to. The configuration lineage, safe editing and snapshots remain at the centre of it.

## Top 10 additions since 1.1

1. **Embedded terminals for Claude Code and Codex.** Start or resume either tool inside LayerCake. Type directly into the terminal, switch sessions, and reach the saved conversation from its terminal header. External Windows Terminal launches remain available.

2. **Several projects in one window.** Each project has its own workspace, configuration navigation and session tabs. Switching projects leaves the others' sessions running. **All sessions** takes you to a terminal and its project together; the active folder's full path stays visible.

3. **Codex configuration and saved chats.** Inspect Codex settings, their sources, instruction files, skills and hooks. Browse saved chats and resume one in its own working folder. Codex configuration is read only; Claude Code configuration keeps its existing editing and snapshot tools.

4. **Project colour cues and clearer session tabs.** A project colour marks its tab, workspace header and terminal frame. A stronger selected-session border remains distinct when a session is waiting. Colours start from the folder path, with open tabs taking the next free palette colour on a collision; closing an earlier tab can change another project's assigned colour, and colours repeat beyond the palette. Folder labels remain the identity. Session tabs also carry provider labels, session colours and activity indicators. Claude Code can report when it is waiting for you. Codex's **Likely waiting** label is an inference, rather than a confirmed approval prompt.

5. **One history timeline for both tools.** Claude Code and Codex chats appear together, ordered by last recorded activity. Provider labels, project/tool filters and **More Codex chats** help find the right conversation. Opening a row does not move it to the top; the ordering covers loaded history.

6. **Useful session names across views.** Rename a chat and use the same name in tabs, headers, History, **All sessions** and the Castle. Optional automatic naming can suggest task names after completed replies. It starts off; naming Codex chats through Claude is a separate opt-in because conversation excerpts go to Anthropic and use Claude allowance or billing.

7. **Move or keep a saved chat in Windows Terminal.** **Move to Windows Terminal** ends the embedded process and resumes the saved chat outside LayerCake. The executable also offers a close-time chooser and per-session **Keep** marks. This resumes conversation history; it interrupts a running step and does not preserve an in-progress command or approval prompt.

8. **Claude Code and Codex in the Castle together.** The Castle can show reporting workers from both tools in the selected checkout. Select a linked worker to open its terminal. The Castle already existed in 1.1; mixed-provider activity is the addition here. Codex reporting can be turned off at launch.

9. **Content diffs before restoring a snapshot.** **Show diff** compares a changed or missing file with its saved copy. Snapshot creation time and available file timestamps help identify what you are restoring. This compares a snapshot with the current file, rather than providing arbitrary snapshot-to-snapshot history.

10. **Build your own terminal HUD.** Choose and reorder status fields, preview narrow or wide terminals, and save separate defaults for Claude Code and Codex. Claude supports one or two rows. Codex uses its native footer fields and controls the final rendering. Defaults apply to subsequent LayerCake launches/resumes; existing sessions keep their layout. Provider configuration files are unchanged, and rendering the HUD makes no model calls.

## Other improvements

- **Optional CLI updates.** Separate controls can check and apply updates for installed Claude Code and Codex CLIs. Automatic updates start off. LayerCake defers while it is using that tool, but cannot reliably detect every external session: close external terminals before updating. Microsoft Store installations use the Store's update path.
- **Build identity.** The window shows the serving version and build time, and a launch warns when it attaches to a different running build. This helps distinguish a newly built executable from an older process still serving the window.
- **Terminal and desktop fixes.** The inherited `NO_COLOR` flag no longer suppresses automatic colours in newly launched embedded terminals. Error windows have a deliberate readable size, and executable builds retry a briefly locked GUI-subsystem write.
- **More accurate AI summary reporting.** Estimates account for the documented Haiku 5.5 price tiers, and a summary stopped by its spending budget says why.
- **Request handling hardening.** Request-body parsing follows authentication checks, and bundled development dependencies have been updated.

## Upgrade and usage notes

To upgrade, close LayerCake and replace the executable with the new download. Close any extra app-profile browser windows left by an older development build before replacing it. Existing settings and snapshots remain in `%LOCALAPPDATA%\LayerCake`. Follow the [README's first-run steps](../README.md#get-started) to unblock a downloaded executable. Windows 11 is the supported, tested platform; Windows 10 has not been tested. The executable is not code-signed.

The installed Claude Code or Codex CLI supplies the account, permissions and model access. LayerCake serves its interface on localhost and sends no telemetry. Sessions, optional AI summaries/naming and optional CLI updaters can contact their providers or update services. Automatic naming and automatic CLI updates start off. See the [network posture](reference.md#network-posture).

The [close-time session chooser](reference.md#closing-layercake-with-sessions-running) belongs to the executable. When running from source, closing the browser does not stop the server; stopping the server ends its embedded sessions.

## Known limits

- Terminal reconnect replay and delayed painting after inactivity remain tracked in [#206](https://github.com/HoustonDonald/LayerCake/issues/206) and [#227](https://github.com/HoustonDonald/LayerCake/issues/227). Multiple sessions can run concurrently, but this release's tab layout shows one terminal at a time; a simultaneous terminal grid remains outside the delivered scope of [#207](https://github.com/HoustonDonald/LayerCake/issues/207).
- Web links now open in your Windows default browser instead of LayerCake's app profile ([#246](https://github.com/HoustonDonald/LayerCake/issues/246)). The executable still follows its profile's lifetime; close old app-profile windows left by previous builds when upgrading.
- Automatic naming has fixture coverage and was checked with real Claude Code 2.1.340 and Codex 0.174.0 saved sample conversations through the production readers and Claude namer. Those examples do not establish naming quality for every task or verify every live interactive hook path. Manual names remain available; further acceptance is tracked in [#221](https://github.com/HoustonDonald/LayerCake/issues/221).
- Claude's reported context percentage can use a different denominator from the model capacity. Session detail labels the percentage as reported and shows capacity separately; the HUD uses the provider's reported value. Codex controls its own footer rendering and its preview is illustrative.

The [v1.5.0 source tag](https://github.com/HoustonDonald/LayerCake/tree/v1.5.0) identifies the release source. Release evidence and remaining scope are recorded in [#248](https://github.com/HoustonDonald/LayerCake/issues/248).

<a name="downloads"></a>

## Downloads

[Download LayerCake.exe for Windows](https://github.com/HoustonDonald/LayerCake/releases/download/v1.5.0/LayerCake.exe). Also available: [checksums](https://github.com/HoustonDonald/LayerCake/releases/download/v1.5.0/SHA256SUMS.txt) and [third-party notices](https://github.com/HoustonDonald/LayerCake/releases/download/v1.5.0/THIRD_PARTY_NOTICES.txt).
