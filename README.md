# LayerCake

See which Claude Code or Codex configuration applies to a project folder and where it comes from.
Edit Claude Code configuration with a backup before every change. Start and switch between both
tools' sessions in LayerCake's embedded terminal. Keep several projects open at once, each with its
own configuration views and running sessions.

![The lineage view of a demo project: the levels from the user's folder down to the project, each with what it holds, and the project's CLAUDE.md open beside them](docs/images/lineage.png)

Claude Code reads its configuration from many places: a managed policy, your user folder, plugins,
and every folder from the drive root down to your project. LayerCake scans them for each project
and shows you:

- **The lineage:** each level in order, what it holds, and what was looked for and not found.
- **What actually applies:** the CLAUDE.md files in the order Claude reads them, the merged settings
  with the rule that merged them, and the agents, skills, commands and MCP servers in effect,
  including any that another one shadows.
- **Safe editing:** edit, create or delete a configuration file. A snapshot is taken first, and the
  Snapshots tab compares any snapshot with what is on disk now and restores it.
- **Change alerts:** a note when a configuration file changes on disk while LayerCake is open.
- **Sessions:** your Claude Code sessions in that project, with their prompts, context use and health.
- **Project workspaces:** switch project tabs while sessions keep running. The active project's full
  path stays visible; **All sessions** switches to a session and its project together.
- **Codex:** user and project settings, instructions, skills, hooks, and local chat history.
- **HUD Builder:** choose and preview separate Claude Code and Codex terminal status layouts,
  applied to sessions you start or resume through LayerCake.
- **The Castle:** a live picture of both tools at work, where each part of your checkout is a room
  that lights up as sessions work in it.

![The Castle, animated: two Claude sessions at work in a demo project, their workers walking between rooms that light up as Claude reads, edits and tests the files in them, and one room raising an alarm](docs/images/castle.gif)

LayerCake runs on Windows 11; Windows 10 should work but has not been tested. It is an independent
project, not made by or affiliated with Anthropic.

## Get started

1. Download **LayerCake.exe** from the
   [latest release](https://github.com/HoustonDonald/LayerCake/releases/latest).
2. Unblock it. Windows marks a file downloaded from the internet, and because LayerCake is not
   code-signed, that mark makes Windows stop it on first run. To clear the mark:
   1. Right-click **LayerCake.exe** and choose **Properties** (or select it and press Alt+Enter).
   2. On the **General** tab, at the bottom, tick **Unblock**.
   3. Click **OK**.

   <img src="docs/images/unblock.png" width="320" alt="LayerCake.exe Properties, General tab: at the bottom, the Security line reads 'This file came from another computer and might be blocked to help protect this computer', with the Unblock checkbox outlined in red, not yet ticked"> <img src="docs/images/unblock-ticked.png" width="320" alt="The same Properties dialog with the Unblock checkbox ticked, ready for OK">

   No **Unblock** checkbox means the file has no mark, and there is nothing to do. In PowerShell,
   `Unblock-File .\LayerCake.exe` does the same thing.
3. Double-click it. There is nothing to install. Its window opens in Edge, which comes with Windows
   (Chrome works too).
   - If you skipped step 2, Windows may say **"Windows protected your PC"**. Click **More info**, then
     **Run anyway**.
4. Choose **Open project**, enter a folder such as `C:\dev\my-project`, and press **Open**.
   Open more folders to work on several projects at once. **New session** starts in the selected project.

Close the window to stop LayerCake.

Web links from LayerCake open in your default browser. If an older LayerCake build left extra
browser windows on its app profile, close those too before replacing the executable.

To check your download, compare its SHA-256 with the one listed on the release page. In PowerShell:

```
Get-FileHash .\LayerCake.exe
```

## What it does on your machine

Read the [privacy statement](PRIVACY.md) for what LayerCake reads and stores, what can reach
third parties, and what the maintainer receives.

- **Stays local, and yours.** It serves its page on `127.0.0.1` only. LayerCake itself makes no
  network requests and sends no telemetry. What you start from it does reach Anthropic or OpenAI,
  through Claude Code or Codex and not through LayerCake: a session you start or resume, the
  optional AI summary, and, if you turn it on, automatic session naming (below). The Codex view asks your installed Codex for its settings and saved
  chats. Optional **CLI updates** in **User Settings** can run the installed tools' updaters,
  which download and apply software updates. Each tool's automatic option starts off.
  A project on a network share is read over the network, like any other file there.
  Other people signed in to the same computer cannot use your LayerCake: each run has a new
  address and a new key, which only your own window is given.
- **Reads** your Claude Code configuration files. It never opens credential files
  (`.credentials.json`, `credentials.json`, `.env`, `.env.local`).
- **Changes your configuration only when you ask** (save, create, delete or restore), and takes a
  snapshot first. Its own data stays in `%LOCALAPPDATA%\LayerCake`. Snapshots are kept for 30
  days in `%LOCALAPPDATA%\LayerCake\snapshots`. They can include files that hold sign-in tokens,
  such as `~\.claude.json`, so keep that folder private, as you would the originals.
- **Spends none of your Claude usage unless you ask it to**, in two ways. The AI summary of a
  session runs only when you click for it. **Automatic session names** are off until you turn them
  on in **User Settings**; then LayerCake asks for a short name after a completed reply with a new
  request, at most 20 times a day. Both use Claude Haiku with a spending budget, and send prompts and
  replies from that session to Anthropic. Naming Codex sessions is a second choice, also off,
  because it sends excerpts of Codex conversations to Anthropic.
- **New Claude Code** and **New Codex** open embedded terminals from the Sessions tab. Each is
  named for its first task, or by a name you give it, to keep tasks apart; or use **Open in Windows Terminal** to launch externally.
  Each open session has a tab that says whether it is waiting for you, working or idle.
  Claude Code sessions report through launch-scoped hooks, to LayerCake on `127.0.0.1`; nothing is
  added to your own Claude Code settings. Codex sessions do the same unless you
  untick **Share Codex activity with LayerCake**; review the reporting hooks when Codex prompts.
  Sessions you start yourself are only read, from Claude Code's own session files.
- **Closing LayerCake ends the sessions running inside it, unless you keep them.** It asks which
  to keep; a kept session reopens in Windows Terminal and carries on from its saved chat.
  The CLIs use their own account, network, and approval settings.

The detail is in the reference: [Network posture](docs/reference.md#network-posture) and
[Write posture](docs/reference.md#write-posture).

## Remove it

Delete `LayerCake.exe` and the folder `%LOCALAPPDATA%\LayerCake`, which holds its snapshots, its own
data and its window's browser profile.

## If something goes wrong

- **A page saying it does not have LayerCake's key:** it was opened from an old window or a bookmark.
  LayerCake uses a new address every time it starts; open it again from `LayerCake.exe`.
- **The exe shows no details:** it has no console. Run it from source (below) with `npm run app` to
  see the same server's output.
- **Hook errors in a Claude session you started from LayerCake:** that session reports to LayerCake,
  so once LayerCake is closed Claude Code shows a hook error for each tool call. They are harmless:
  Claude does not see them and no usage is spent. Open LayerCake again, or start new sessions
  yourself.
- **Found a bug?** Open an issue with the Bug report form. Support is best effort, from one person;
  [SUPPORT.md](SUPPORT.md) says what is supported and how to contribute. For a security problem,
  see [SECURITY.md](SECURITY.md) instead.

## Run from source

You need [Node.js](https://nodejs.org) 20.19 or later (on Node 22, 22.12 or later) and Git.

```
git clone https://github.com/HoustonDonald/LayerCake.git
cd LayerCake
npm install
npm run app
```

`npm run app` builds the page, starts LayerCake and opens its window. Running from source also gives
you the command line tool, which answers without opening a window:

```
npm run cli -- here C:\dev\my-project     what applies in that folder, in about 20 lines
npm run cli -- tree C:\dev\my-project     every level and its files
```

The other commands are listed in the [reference](docs/reference.md#requirements). To build your own
`LayerCake.exe`, run `npm run build:exe` (Windows only; it lands in `dist\`). The test suite is
`npm run smoke`.

## More

- [Full reference](docs/reference.md): everything it scans, every view, and every known limit.
- [Support](SUPPORT.md): what to expect, what is supported, and how to contribute.
- [Privacy statement](PRIVACY.md): local data, retention, third-party sharing and removal.
- [Security policy](SECURITY.md): how to report a vulnerability.
- [MIT License](LICENSE).
- [Still Legacy](https://stilllegacy.com): the maintainer's site, including a
  [write-up of LayerCake 1.5](https://stilllegacy.substack.com/p/layercake-15-the-configuration-viewer).
