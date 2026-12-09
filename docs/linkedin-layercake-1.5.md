# LinkedIn announcement draft

> Companion to the 1.5 release announcement, tracked in #247. Nothing has been posted to LinkedIn. The research notes after the divider are not part of the post.

I started building LayerCake because I wanted to understand what my Claude Code sessions were inheriting. Which instructions applied to a project, where did they come from, and what settings were taking precedence?

A configuration viewer seemed like a reasonable place to start.

Version 1.5 brings Claude Code and Codex terminals, several projects in one window, and a shared history of their conversations. The original configuration views and backups are still there.

One addition I'm particularly pleased with is color coding for projects. I still start typing in the wrong project window. Research on [preattentive processing](https://facultypsy.hope.edu/psychlabs/exp/visualsearch/readings/TreismanGelade_1980.pdf) shows that distinctive colors can help targets stand out during visual search. There is a related UI principle, [recognition rather than recall](https://www.nngroup.com/articles/recognition-and-recall/): keep useful cues visible instead of making people remember information from another screen. A color around the terminal gives me a cue I can recognize without stopping to read the folder name. Unfortunately, I've not gotten any better at multitasking, despite what I like to think sometimes.

Then there's the Castle, an activity display with rooms that light up as the tools work. It could have easily been a lava lamp. I wanted something I could see across the room and know whether the AI was still working.

LayerCake is for people like me. Tech-savvy non-developers who like to poke and prod at apps, to learn by doing. Hopefully, it makes some of what's happening behind the scenes easier to follow.

Version 1.5 is available on [GitHub](https://github.com/HoustonDonald/LayerCake/releases/tag/v1.5.0), along with the source and setup instructions.

If you've been experimenting with these tools, I'd enjoy hearing what you're doing with them. Opinions about the Castle are also welcome.

---

## Research notes (not part of the LinkedIn copy)

Sources consulted December 9, 2026. Preattentive processing and recognition rather than recall are related design ideas, but describe different processes: directing visual attention and retrieving information from memory.

- **Experimental evidence: Treisman and Gelade (1980), [A Feature-Integration Theory of Attention](https://facultypsy.hope.edu/psychlabs/exp/visualsearch/readings/TreismanGelade_1980.pdf).** Visual-search experiments compared targets distinguished by individual features, including color, with targets requiring combinations of features. In Experiment I, successful feature searches were much less affected by additional distractors than searches for a color/shape conjunction. This supports using distinctive color as a visual-search cue, rather than claiming that identifying a project's meaning needs no attention.
- **Experimental evidence: Healey, Booth and Enns (1996), [High-Speed Visual Estimation Using Preattentive Processing](https://healey.csc.ncsu.edu/publications/15840-high-speed-visual-estimation-using-preattentive-processing).** Experiments found rapid, accurate proportion estimates using hue or orientation, within tested limits on presentation duration and feature differences. This is evidence for useful early visual processing, not a test of project recognition or terminal mistakes.
- **Modern theoretical context: Wolfe (2021), [Guided Search 6.0](https://doi.org/10.3758/s13423-020-01859-9).** The model describes early information guiding selective attention, with attended items then compared against target representations in memory. Spotting a color and recognizing which project it represents should not be treated as the same operation.
- **UI guidance: Budiu (2024), [Memory Recognition and Recall in User Interfaces](https://www.nngroup.com/articles/recognition-and-recall/).** Nielsen Norman Group explains how visible information and contextual cues can make retrieval easier than recall from scratch. This is a usability explanation, not an experiment demonstrating a benefit in LayerCake.

Application to LayerCake is a design inference: a learned project/color association can provide another orientation cue alongside the folder label. These sources do not establish that LayerCake's current palette prevents wrong-project typing, improves multitasking, or eliminates conscious thought. Color distinguishability and association consistency matter; the current implementation's collision handling can change an assigned color when earlier project tabs close, as disclosed in the release notes.
