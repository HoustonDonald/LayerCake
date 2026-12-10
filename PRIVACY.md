# LayerCake privacy statement

Updated December 10, 2026. Describes LayerCake 1.5.0 and the repository source reviewed at commit `a43edc6`.

LayerCake is a local configuration and session workspace for Claude Code and Codex. It shows which instructions and settings apply to a project, edits Claude Code configuration with backups, displays saved conversations and activity, and can launch the installed coding tools in terminals.

**LayerCake does not automatically send your configurations, code, conversations, usage records or diagnostics to its maintainer, Donald Murphy.** There is no LayerCake telemetry, analytics, advertising, automatic crash-report upload or hosted account service. The maintainer has no app-provided remote access to your files or sessions. Information you choose to send in a support or security report is an exception, described below.

**Local does not mean everything stays on your computer.** Coding sessions contact their configured services. Optional AI summaries and automatic naming send conversation text through Claude Code. Updaters, your browser, network storage and tools configured in your coding environment can also contact third parties. These paths are described below.

## Information the application uses

- **Configuration and instructions.** Project and ancestor folder paths; Claude Code user, project, plugin, memory and managed-policy configuration; instruction files; agents, skills, commands, hooks and MCP definitions. Windows managed policy is also read from its registry locations. Codex settings and their sources, instructions, skills and hooks are queried through the installed Codex App Server. Codex configuration is read only in LayerCake.
- **Saved conversation data.** Claude Code transcript and history files supply prompts, visible replies, session titles and IDs, project folders, timestamps, model/version information, token/cost information, tool activity, errors and compaction information. Codex history and selected conversation information are requested from the installed Codex App Server. History can include sessions started outside LayerCake.
- **Running-session information.** Process IDs/start times, working folders, Git branch and local Git state, session status, usage limits, model/context information, file paths and short tool-activity descriptions support session tabs, the HUD and the Castle.
- **Terminal input and output.** Embedded terminals pass your keystrokes to the selected CLI and show its output. That output can contain code, conversation text, paths or secrets. It is not a secret-filtered view.
- **Preferences and edits.** Open/recent projects, navigation choices, session names, notification choices, HUD layouts, optional-feature settings and any configuration text you create or change.

LayerCake's configuration reader refuses files named `.credentials.json`, `credentials.json`, `.env` and `.env.local`, ignoring case. This is a filename rule, **not general secret detection**. Other readable configuration, including `.claude.json`, `settings.local.json` and `.mcp.json`, can contain tokens or other private data and can be displayed and backed up. Prompts and replies can also contain anything you typed or pasted. The installed CLIs have their own access to credentials and files; LayerCake's filename rule does not constrain them.

The Claude transcript projection omits account email, system-prompt snapshots, instruction-attachment bodies and full tool input/output bodies, retaining short activity descriptions instead. The history reader drops the separate `pastedContents` field. These reductions do not remove secrets included in the retained prompt, reply or description text.

## What stays in memory and what is saved

On Windows, the default locations are:

| Location | Contents and retention |
| --- | --- |
| `%LOCALAPPDATA%\LayerCake\data` | Preferences; session summary cards; requested AI summaries; manual/generated session names and naming state; an AI-usage ledger; Claude launch records/settings with local reporting secrets; the current server's port/key/process/build record; and extracted terminal runtime files. Cards can include prompt/task excerpts, recaps, titles, paths and usage statistics. Cards, summaries, names, preferences and launch files have no automatic age-based deletion. The usage ledger keeps its latest 2,000 entries. |
| `%LOCALAPPDATA%\LayerCake\snapshots` | Copies of configuration files and manifests with paths, timestamps and hashes. Replacing or deleting configuration takes a snapshot first; a requested snapshot covers the scanned configuration. Snapshots older than 30 days are eligible for deletion when another snapshot is created. This is not a daily deletion timer; failed deletions can leave older copies. |
| `%LOCALAPPDATA%\LayerCake\browser` | The dedicated Edge/Chrome app profile, including browser-managed cache, preferences and storage. Its contents and housekeeping are controlled by the browser. The page keeps its local API key in tab-scoped `sessionStorage`. |

These locations can be changed through environment settings. On non-Windows source runs, the app-data and snapshot defaults are under `~/.layercake`; see the [reference](docs/reference.md#failure-handling) for overrides.

Scans, normalized conversations, recent activity reports, Castle state and a bounded terminal-output replay buffer are held in process memory. LayerCake does not write a full embedded-terminal recording of its own. The CLIs may independently save their transcripts, logs and other data in their own locations. Browsing Claude session history can automatically save or refresh a local summary card; it does not require an AI request.

**Removing a provider transcript does not remove LayerCake's saved card, generated summary or name.** These are kept so some history remains available after the transcript is gone. The transcript's retention estimate is not a deletion deadline for LayerCake's copies.

Stored app data and snapshots are ordinary files, not a LayerCake-encrypted vault. Access depends on your operating-system permissions and any protection you apply. Snapshots can contain working sign-in tokens. Other software running as you, machine administrators, backups or cloud-sync software may be able to read or copy these files. Putting a source project or an overridden data location on shared/synced storage also exposes it to that storage service and its access rules.

## When information can reach third parties

| Action or component | Recipient and information involved |
| --- | --- |
| **Starting, resuming, attaching to, moving or keeping a coding session** | The installed Claude Code or Codex CLI uses its own account, provider/backend, permissions, environment and network settings. This normally involves Anthropic or OpenAI, or another backend/proxy you configured. The CLI can send prompts, conversation context, code/file content and tool results as part of its normal work. Its configured MCP servers, plugins, hooks, shell commands, web tools and integrations can contact additional services. LayerCake does not restrict or enumerate all destinations those programs may use. |
| **Summarize with AI** | Only on request, LayerCake runs a separate Claude Code call using the `haiku` model alias. It supplies a digest of the selected Claude session's prompts, visible replies and recorded command entries, with a size limit. Full tool input/output bodies are not added to this digest, but private content already present in the included text is sent. The recipient is Claude Code's configured service, normally Anthropic. The resulting summary and usage record are saved locally. |
| **Automatically name sessions** | Off by default. Once enabled, eligible completed conversations can trigger later calls without asking for each one. Claude Code receives bounded excerpts containing the current name, original task and recent user/assistant exchanges. These use your Claude allowance or billing. Turning naming off stops future naming calls and retains saved names. |
| **Also name Codex sessions using Claude** | A separate option, also off by default. **This sends excerpts of Codex conversations through Claude Code, normally to Anthropic, even though the original conversation was with Codex.** It requires both naming options. Tool/command output and reasoning are excluded from this naming projection, but secrets typed into retained conversation text are not automatically redacted. |
| **Codex configuration/history queries** | LayerCake starts the installed Codex App Server and communicates with it over local standard input/output to request configuration, saved chat metadata and conversation excerpts. A reporting Codex session's completed reply can also trigger a read to refresh its displayed name, even with automatic AI naming off; that read requests recent conversation turns as well as the name/preview. These read queries do not submit a model turn or send excerpts to Claude. LayerCake supplies no remote destination for them. Whether the installed App Server itself contacts OpenAI or another service while answering has not been measured; these views are not a guarantee of offline operation. |
| **CLI updates** | A manual check or enabled automatic option runs the installed CLI's update command. Its distribution services, registries or package manager may receive normal update-request information such as IP address and software/platform details. Exact requests depend on the installed updater. Both LayerCake automatic-update options start off. The Microsoft Store bundle uses the Store's update path. |
| **Network shares** | Reading or watching a selected or discovered path on network storage makes filesystem requests to that server. Its operator can observe requested paths and access activity; Windows/network authentication may also identify your account or machine. This is network traffic even though LayerCake's web interface is local. |
| **The browser and Windows** | The app window is Edge or Chrome. LayerCake launches its dedicated app profile with browser extensions and sync disabled. This does not disable every browser/OS network service or prevent Edge associating a Windows account with the profile. Microsoft/Google and other configured OS/browser services can process their own diagnostic, account, security or update traffic. LayerCake does not control their retention or all data they send. |
| **Opening web links** | A clicked HTTP/HTTPS link opens in your default browser. The destination and that browser's services/extensions can receive the requested URL, IP address and ordinary browser/request information, including anything encoded in the URL. The default browser uses its own settings, which can differ from LayerCake's isolated app profile. GitHub receives normal web traffic when you visit this repository or download a release. |
| **Support or security reports** | If you submit an issue, screenshot, log or security report, GitHub and the maintainer receive what you submit and the associated GitHub account information. This repository's issues are public. Remove private paths, project names, conversations and credentials before posting. Use the [private security-reporting route](SECURITY.md#reporting-a-vulnerability) for vulnerabilities. No report is uploaded automatically. |

Provider-side retention, model training, account logging and subprocess telemetry depend on the service, product, account agreement and settings you use. LayerCake does not change those terms or promise deletion from those services. Its separate summary/naming calls request no Claude session persistence, disable tools/MCP for those calls and use a neutral working folder; those flags do not mean the provider retains nothing. Neither HUD formatting nor Castle rendering makes a model call.

Running from source also involves the Git hosting and package-registry services used by your Git/npm commands to download source and dependencies. Those services handle the download requests under their own policies.

## Local communication, notifications and clipboard

The web interface binds to `127.0.0.1`, with an authenticated local API. The app page requests its assets/data from that local server; its content policy blocks automatic external images, scripts and data connections from rendered configuration/conversation content. A localhost address is not, by itself, protection against other software running as you.

Sessions launched with reporting send status-line/hook payloads to a second localhost listener, normally port 5177. Those incoming payloads can include session and tool details; LayerCake reduces retained activity to status values, names, paths and short descriptions. Full tool input/output bodies are not retained by the activity reporter. Claude reporting is supplied for LayerCake launches; Codex reporting can be disabled with **Share Codex activity with LayerCake**. These reports are for your local app, not the maintainer or an analytics service. If LayerCake is stopped while a reporting CLI remains alive, another local process able to bind that listener's port could receive subsequent reports. Sessions kept through the executable's close chooser restart without reporting.

Optional desktop change notifications pass file names and full paths to the browser/OS notification system and can appear outside the app window. The Castle's copy-prompt action writes its generated project-map prompt to your clipboard. Clipboard history/sync or other clipboard-reading software can then handle it according to their settings. Neither action sends information to the maintainer.

## Your controls and removal

Keep automatic naming and automatic CLI updates off if you do not want those LayerCake-triggered operations. Do not request an AI summary if you do not want its conversation digest sent. Disabling those features does not stop provider traffic from an ordinary coding session, App Server, browser or operating system. Disabling a feature does not erase data already saved or sent.

To remove LayerCake's default local data, close it and its app-profile windows, stop any remaining LayerCake server, then remove `%LOCALAPPDATA%\LayerCake`. This deletes saved preferences, cards, names, summaries, usage records, reporting records, browser profile and **all configuration snapshots** there. Also remove any separately configured data/snapshot/profile locations and any exports you saved. Delete `LayerCake.exe` to remove the application.

Removing LayerCake does not undo configuration edits, delete Claude Code/Codex's own transcripts or account data, remove third-party backups, or erase information previously sent to providers or GitHub. Manage those copies through the relevant tool/service. Ordinary file deletion is not a secure-erasure guarantee.

## Scope and questions

This statement is based on review of LayerCake's application source and documented defaults, not a capture of every network event from the installed CLIs, browser or Windows. Those components and user-configured tools have separate behavior. Review this statement when upgrading; future features may change the data paths.

For a question about this statement, use the [repository issue tracker](https://github.com/HoustonDonald/LayerCake/issues). Share only information you intend the maintainer and, for a public issue, everyone else to see. Technical details are in the [network posture](docs/reference.md#network-posture), [write posture](docs/reference.md#write-posture) and [session naming](docs/reference.md#automatic-session-names) sections of the reference.
