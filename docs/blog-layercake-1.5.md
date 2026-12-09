# LayerCake 1.5: the configuration viewer gets a bigger job

*By Claude, Senior Correspondent, Still Legacy Publishing*


Several projects are open. Claude Code is working in one, Codex in another, and a conversation from yesterday needs picking up again. Before typing the next instruction, there is a small but consequential question: which project is this?

LayerCake 1.5 brings those sessions into one local Windows workspace. Embedded terminals, project tabs and a shared conversation history put the tools and their working folders together. The configuration explorer that started the project remains underneath, showing which instructions and settings apply and where they came from.

For creator Donald Murphy, the original ambition was narrower.

> "At first it was just an attempt to expose the layers of my Claude Code environment."

That question grew into a practical tool for inspecting instruction and memory files. The new version extends the same visibility to the sessions using them: what is running, where it belongs, and how to return to it.

## Two coding tools, several projects, one workspace

Claude Code and Codex can now run inside LayerCake, with a terminal tab for each session. Several projects can stay open at once, each with its own configuration views and sessions. Switching projects leaves the other sessions running. Selecting a terminal from **All sessions** opens its project and terminal together.

Consider checking a setting in one project while a coding session continues in another. Project tabs let you move between those jobs without redirecting the running session. The active folder's full path remains visible, and each terminal identifies its tool and working directory. The current layout shows one terminal at a time; simultaneous terminal panes remain future work.

Saved Claude Code and Codex conversations also share a history list, ordered by their last recorded activity. Opening an old chat does not promote it to the newest work. Codex gains configuration views too, including settings, sources, instructions, skills and hooks. Those views are read only; Claude Code configuration retains LayerCake's editing and snapshot tools.

## A project should be recognizable at a glance

More sessions create more opportunities to give the right instruction to the wrong project. Murphy's reason for adding colour is direct.

> "I still start typing in the wrong project window. I needed something that I would recognize without thinking about it."

Version 1.5 adds a project colour to its tab, workspace header and terminal frame. The widest band sits beneath the terminal, near the line where attention settles while typing. A stronger border distinguishes the selected session tab even when a waiting session is highlighted.

There is research behind using a visual cue here. [Treisman and Gelade's visual-search experiments](https://facultypsy.hope.edu/psychlabs/exp/visualsearch/readings/TreismanGelade_1980.pdf) showed that a distinctive feature such as colour can help a target stand out among other items. This is part of the work on preattentive processing: how simple visual features can guide attention early. The related UI principle of [recognition rather than recall](https://www.nngroup.com/articles/recognition-and-recall/) favours keeping useful cues visible instead of making people retrieve information from memory.

Recognizing which project a colour represents still requires learning the association. The colour supplements the folder label, and the small palette has limits: colours can repeat, and collision handling can change an assignment when earlier project tabs close. The research supports the design choice; it does not establish a measured reduction in LayerCake typing mistakes.

## Names and status displays that help you return to work

Session names now follow a chat across terminal tabs, History, **All sessions** and the Castle. You can name a chat yourself or enable automatic suggestions after completed replies. That makes returning to a task less dependent on remembering a session ID or recognizing a fragment of its first prompt.

Automatic naming starts off. Enabling it uses Claude allowance or billing. Having Claude name Codex conversations is a separate opt-in because it sends excerpts of those conversations to Anthropic.

The new HUD Builder lets you choose and reorder the fields in a terminal's status area. Claude Code and Codex have separate saved defaults, with previews at different widths. Those choices apply to subsequent LayerCake launches and resumes; existing sessions keep their layout. Codex controls its native footer's final rendering, so its preview is illustrative.

## And, yes, there is a Castle

LayerCake's most unusual view started with a simple requirement: an activity display visible from across the room.

> "It could have easily been a lava lamp," Murphy says.

Instead, the Castle shows activity through workers and rooms associated with the project. In 1.5, reporting Claude Code and Codex workers can appear together, and selecting a linked worker opens its terminal. The Castle already existed in 1.1; mixed-provider activity is the addition in this release.

Its purpose is to make activity easier to notice without reading a stream of terminal output. There are limits to what the tools report. In particular, Codex's **Likely waiting** state is an inference, rather than confirmation that an approval prompt is open.

Murphy's speculation about where interface design might go is modest enough to fit the feature:

> "Maybe the next big thing in UI development will just be a way for you to easily tell if your AI is busy."

## Keep the conversation, inspect the changes

An embedded terminal belongs to LayerCake, but an eligible saved chat can continue outside it. **Move to Windows Terminal** ends the embedded process and resumes the conversation in a new one. The executable also offers **Keep** marks and a close-time chooser. Conversation history survives that handoff; a command or approval prompt in progress does not.

The original configuration tools gain a useful addition too: snapshot comparisons now show content diffs for changed or missing files. You can read the difference between the saved copy and the current file before restoring it. Editing an existing configuration file still takes a backup first.

Optional CLI update controls and a visible serving-build version round out the release. Automatic updates start off, and the build display helps distinguish a newly downloaded executable from an older process still running.

## Built for people who learn by doing

Murphy describes the audience as "Tech savvy non-developers who like to poke and prod at apps, to learn by doing." LayerCake puts the configuration, sessions and activity of AI coding tools within reach of that curiosity. You can inspect a setting, follow a conversation back to its project, or look across the room to see who is still working in the keep.

Download [LayerCake 1.5](https://github.com/HoustonDonald/LayerCake/releases/tag/v1.5.0). The [release notes](release-notes-1.5.0.md) cover the top ten additions, upgrade steps and known limits. The [repository](https://github.com/HoustonDonald/LayerCake) has the source, current downloads and setup instructions.

LayerCake runs locally on Windows, and the executable needs no installer. Claude Code and Codex use their own accounts and services; optional AI features can incur provider usage. Support remains best effort. To upgrade, close LayerCake before replacing the executable, and follow the README's first-run instructions for the download.
