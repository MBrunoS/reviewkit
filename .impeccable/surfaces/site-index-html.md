---
version: 1
slug: "site-index-html"
primary_target: "site/index.html"
related_targets: []
---

# Landing page

- **Scope:** public landing page, `site/index.html`, static HTML/CSS, one tiny script for Copy. Rendered docs follow later as a second surface (Read mode) in the same world.
- **Mode:** Persuade.
- **Audience:** PR reviewers arriving from a launch post (HN, Reddit, X/Bluesky): skeptical, scanning, deciding in seconds.
- **Job:** understand the idea and copy the install command.
- **Proof:** real report excerpt from ReviewKit's own PR #117 review (`.review/pr-117/runs/2/report.md`); real TUI capture (`reviewkit ui 117-2`, captured with tmux). Replace the TUI capture with a finished review's findings tab when one exists.
- **Quality bar:** Linear, Graphite (user-named).
- **Anti-goals:** AI-hype tone, generic SaaS card template, overclaiming (never approves or merges; JS/TS on GitHub only), heavy page (works without JS).
- **Open decisions:** hosting and domain; install URL changes at #51 (public repo).

## Direction contract

- **THESIS:** The category standard, played straight: a dark dev-tool page at Linear and Graphite craft. It refuses the AI-review hype version of that page (sparkles, glow, three icon cards) by letting ReviewKit's real output carry every claim.
- **OWN-WORLD:** Near-black blue-tinted ground, two lifted surface steps, hairline borders, warm off-white text, one cool blue accent for links and focus; finding categories keep their own muted red, amber, blue, grey marks. Geist for text and headlines, Geist Mono only for commands, paths and real output. Light primary button, quiet secondary.
- **STORY:** The visitor reads the one-line idea, copies the install, sees the two questions (what should be tested, is it tested) and the revert check proving it, reads a real report excerpt, sees the TUI, checks depth, requirements and limits, and copies the install again at the close.
- **FIRST VIEWPORT:** Slim nav (wordmark; How it works, The report, Docs, GitHub). Centred headline at display scale, one-sentence lede, the install command in a terminal block with an in-place Copy, then two buttons (Copy install primary, Read the docs secondary). The top edge of the real report excerpt starts below the fold line on desktop.
- **FORM:** canon (the usual), chosen by the user from the safer re-roll; seed:b39b6cf310fe88db.
- **FINISH:** "unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance"
