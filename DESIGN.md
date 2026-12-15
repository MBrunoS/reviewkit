---
name: ReviewKit
description: Check that a pull request's tests test the change.
colors:
  bg: "oklch(0.165 0.018 292)"
  surface: "oklch(0.2 0.021 292)"
  surface-2: "oklch(0.235 0.024 292)"
  line: "oklch(0.31 0.03 292)"
  line-soft: "oklch(0.26 0.024 292)"
  text: "oklch(0.95 0.012 298)"
  text-2: "oklch(0.8 0.025 295)"
  text-3: "oklch(0.67 0.035 294)"
  accent: "oklch(0.72 0.165 297)"
  accent-strong: "oklch(0.86 0.075 296)"
  on-accent: "oklch(0.193 0.026 294)"
  good: "oklch(0.79 0.131 162)"
  blocker: "oklch(0.72 0.18 10)"
  should: "oklch(0.82 0.127 75)"
  improve: "oklch(0.74 0.131 264)"
  follow: "oklch(0.7 0.03 294)"
  tui-ground: "#15121f"
  tui-text: "#e4def5"
  tui-text-strong: "#f4f0ff"
  tui-accent: "#b18cff"
  tui-muted: "#8b84a6"
  tui-border: "#4a4266"
  tui-pill: "#3a2e66"
  tui-selected: "#5b3fa8"
  tui-selected-fg: "#ffffff"
  tui-selected-muted: "#d6c9ff"
  tui-good: "#5fd4a0"
  tui-brand-pink: "#ff7ab2"
  drench-lede: "#ece6ff"
typography:
  display:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "clamp(2.5rem, 1.6rem + 3.6vw, 4.5rem)"
    fontWeight: 600
    lineHeight: 1.04
    letterSpacing: "-0.035em"
  headline:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "clamp(1.75rem, 1.3rem + 1.6vw, 2.5rem)"
    fontWeight: 600
    lineHeight: 1.12
    letterSpacing: "-0.025em"
  title:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.375rem"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "-0.015em"
  subtitle:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 600
    lineHeight: 1.35
    letterSpacing: "-0.01em"
  lede:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 400
    lineHeight: 1.55
  body:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.6
    fontFeature: "\"ss01\""
  label:
    fontFamily: "Geist, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 500
    lineHeight: 1
  mono:
    fontFamily: "Geist Mono, ui-monospace, DejaVu Sans Mono, Menlo, monospace"
    fontSize: "0.92em"
    fontWeight: 400
rounded:
  radius: "12px"
  control: "9px"
  inline: "5px"
spacing:
  wrap: "72rem"
  gutter: "1.5rem"
  nav: "4rem"
  section: "clamp(4.5rem, 9vw, 7rem)"
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.on-accent}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "0 1.2rem"
    height: "2.75rem"
  button-primary-hover:
    backgroundColor: "{colors.accent-strong}"
    textColor: "{colors.on-accent}"
  button-secondary:
    backgroundColor: "{colors.surface-2}"
    textColor: "{colors.text}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "0 1.2rem"
    height: "2.75rem"
  button-primary-drench:
    backgroundColor: "{colors.tui-selected-fg}"
    textColor: "{colors.tui-ground}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "0 1.2rem"
    height: "2.75rem"
  button-primary-drench-hover:
    backgroundColor: "{colors.drench-lede}"
    textColor: "{colors.tui-ground}"
  button-secondary-drench:
    backgroundColor: "oklch(0 0 0 / 0.18)"
    textColor: "{colors.tui-selected-fg}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "0 1.2rem"
    height: "2.75rem"
  button-secondary-drench-hover:
    backgroundColor: "oklch(0 0 0 / 0.3)"
    textColor: "{colors.tui-selected-fg}"
  copy-button:
    backgroundColor: "transparent"
    textColor: "{colors.tui-selected-muted}"
    typography: "{typography.label}"
    rounded: "{rounded.control}"
    padding: "0.4rem 0.65rem"
  copy-button-hover:
    backgroundColor: "{colors.tui-selected}"
    textColor: "{colors.tui-selected-fg}"
  copy-button-done:
    textColor: "{colors.good}"
  code-block:
    backgroundColor: "{colors.tui-ground}"
    textColor: "{colors.text}"
    typography: "{typography.mono}"
    rounded: "{rounded.radius}"
    padding: "1.1rem 1.1rem 1.2rem"
  panel-title-bar:
    backgroundColor: "{colors.tui-pill}"
    textColor: "{colors.tui-selected-muted}"
    typography: "{typography.label}"
    padding: "0.7rem 1.1rem"
  terminal:
    backgroundColor: "{colors.tui-ground}"
    textColor: "{colors.tui-text}"
    typography: "{typography.mono}"
    rounded: "{rounded.radius}"
    padding: "1rem 1.1rem 1.2rem"
  output-panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.radius}"
    padding: "clamp(1.25rem, 3vw, 1.75rem)"
  selected-row:
    backgroundColor: "{colors.tui-selected}"
    textColor: "{colors.tui-selected-fg}"
    padding: "0.65rem 1.1rem"
  section-drench:
    backgroundColor: "{colors.tui-selected}"
    textColor: "{colors.tui-selected-fg}"
    padding: "clamp(5rem, 10vw, 8rem) 0"
  verdict:
    backgroundColor: "{colors.surface-2}"
    textColor: "{colors.text-2}"
    rounded: "{rounded.control}"
    padding: "0.8rem 1rem"
  inline-code:
    backgroundColor: "{colors.surface-2}"
    textColor: "{colors.text}"
    typography: "{typography.mono}"
    rounded: "{rounded.inline}"
    padding: "0.05em 0.35em"
  kbd:
    backgroundColor: "{colors.tui-pill}"
    textColor: "{colors.tui-selected-muted}"
    typography: "{typography.mono}"
    rounded: "{rounded.inline}"
    padding: "0.05em 0.4em"
  nav:
    backgroundColor: "oklch(0.165 0.018 292 / 0.86)"
    textColor: "{colors.text-2}"
    typography: "{typography.label}"
    height: "{spacing.nav}"
---

# Design System: ReviewKit

## Overview

**Creative North Star: "The Shown Work"**

ReviewKit's pages play the dark developer-tool page straight, at the craft level of Linear and Graphite, and let the product's real output carry every claim. A claim about the revert check sits next to the report lines that show it; a claim about the terminal UI sits on a real capture of it. The page frames evidence: lifted panels, hairline borders, monospace for anything that came out of a terminal, and quiet type around it.

The world is a near-black, violet-tinted ground with two lifted surface steps, faintly lavender off-white text and a single lavender accent that means "you can act here" (links, focus, the main button). It is the same lavender the terminal UI uses for its accent, so the page and the terminal read as one product. The terminal UI's own purples dress everything that stands in for output (install blocks, evidence and report panels, the terminal capture, keys) and fill the one drenched section that closes the page, so the page carries the TUI's colour without spending its accent. The only other hues are the four finding-category marks and one green for a check that passed, and they mean the same thing on every page they appear. Everything else is spacing, weight and tone.

It refuses the AI-review hype version of this page: no sparkles, no glow, no gradient halos, no row of three icon cards. If a section needs a picture, it uses something ReviewKit actually printed.

**Key Characteristics:**
- Near-black violet-tinted ground, two lifted surfaces, hairline borders.
- Faintly lavender off-white text in three tones; one lavender accent, shared with the TUI, for links, focus and the primary button.
- Output surfaces wear the TUI's purples: a purple-bordered body under a filled purple title bar.
- One drenched section per page, in the TUI's selected-row purple, wall to wall.
- Four category marks in the TUI's tones (rose red, amber, blue, grey), used only for finding categories; one green for a passed check.
- Geist for all prose and headings; Geist Mono only for commands, paths, keys and real output.
- Real captured output is the illustration; there is no decorative imagery.
- Flat surfaces separated by tone and hairlines; only terminal-like blocks cast a soft ambient shadow.

## Colors

A low-chroma, violet-tinted near-black scale with a faintly lavender text white and one lavender accent taken from the TUI; the TUI's deeper purples dress output and one closing wall, and colour is otherwise held back so the category marks can mean something.

### Primary
- **Signal Lavender** (`accent`, ≈ #b18cff): links (1px underline, 0.2em offset), the focus ring, text selection at 38% alpha, and the primary button's fill. Nothing decorative. It is the same colour as the TUI's accent (`tui-accent`), so the page and the terminal read as one product.
- **Signal Lavender, Lifted** (`accent-strong`, ≈ #d6c9ff): link hover and primary button hover only. Same value as the TUI's `tui-selected-muted`, which carries every lilac on output surfaces.
- **On Lavender** (`on-accent`, ≈ #15121f): text on a lavender fill (the primary button). Same as the TUI's ground.

### Neutral
- **Night Desk** (`bg`, ≈ #0e0d16): page ground, and the ground of cells inside hairline grids; also the browser's `theme-color`.
- **Raised Panel** (`surface`, ≈ #16141f): the first lift: the body of the evidence and report panels.
- **Inset Chip** (`surface-2`, ≈ #1e1c29): the second lift: secondary buttons, verdict box, inline code.
- **Hairline** (`line`, ≈ #302e3e): borders of buttons; the rule above the depth levels.
- **Soft Hairline** (`line-soft`, ≈ #24222f): dividers inside panels, section rules, table rows, the nav's bottom edge.
- **Paper White** (`text`, ≈ #efedf6): headings, strong text, values in output, commands in install blocks; the skip link's fill. The lightest neutral, with only a trace of lavender.
- **Graphite** (`text-2`, ≈ #bebbcd): body copy, ledes, descriptions, nav links.
- **Slate** (`text-3`, ≈ #9691a9): captions, table headers, prompts (`$`), list markers, terms in the evidence panel. It is the lowest text tone; nothing goes dimmer.

### TUI purples (output surfaces and the drench)
The terminal UI's truecolor palette (`scripts/tui/theme.ts`). Five of its tokens leave the capture and dress the page's output surfaces and its one drenched section; the rest stay inside the terminal capture.
- **TUI Ground** (`tui-ground`, #15121f): the body of install blocks and the terminal capture; text on the drench's white primary button.
- **TUI Border** (`tui-border`, #4a4266): the 1px border of every output surface and of keys.
- **TUI Pill** (`tui-pill`, #3a2e66): the filled title bar of every output surface; the fill of keys.
- **TUI Selected Row** (`tui-selected`, #5b3fa8): the drenched section's wall, the one selected row in a panel, and the Copy button's hover fill.
- **TUI Selected Muted** (`tui-selected-muted`, #d6c9ff): text in title bars, keys, the Copy button and the selected row's term; at 35% alpha, the Copy button's outline and the "Sample data" pill's border.
- **TUI Selected Text** (`tui-selected-fg`, #ffffff): text on `tui-selected` (the drench's heading, the selected row's value, the Copy button on hover) and the drench's primary button fill.
- **Drench Lede** (`drench-lede`, #ece6ff): the drenched section's lede, and its primary button's hover fill.
- Capture only: `tui-text`, `tui-text-strong`, `tui-accent`, `tui-muted`, `tui-good`, `tui-brand-pink` colour the terminal capture's text and never appear on the page around it.

### Finding categories
These match the TUI's own tones, so a category looks the same in the terminal and on the page.
- **Blocker Red** (`blocker`, ≈ #ff6b8b): Blocker. A rose red, the TUI's bad tone.
- **Should-fix Amber** (`should`, ≈ #f5b85f): Should fix, including its tag text. The TUI's warn tone.
- **Improvement Blue** (`improve`, ≈ #82aaff): Test improvement. The TUI's info blue, distinct from `accent`.
- **Follow-up Grey** (`follow`, ≈ #9f9bb0): Follow-up, a violet-leaning grey.

### Status
- **Pass Green** (`good`, ≈ #5fd4a0): a check that passed: the Copy button's "Copied" state (text and border). The TUI's good tone (`tui-good`). Never a fill, never decoration.

### Named Rules
**The One Accent Rule.** Lavender (`accent`) is for things you can act on: links, focus, and the primary button, which is the accent's one fill. Outside the drenched section it is the page's only interactive colour, with one carve-out: a control inside an output surface's title bar (the Copy button) wears that bar's `tui-*` purples. A lavender on the page that is not a link, a focus ring, the selection or the primary button is a mistake. The `tui-*` purples are not the accent: they dress output surfaces and the drench, and never mark a link.

**The Category Colour Rule.** Red, amber, blue and grey belong to the four finding categories, always in that pairing, always as a small dot (0.55rem) beside the category's name, never as a fill or a decorative tint. The colour never stands in for the word.

**The One Drench Rule.** A page has at most one drenched section: `tui-selected` wall to wall, white heading, Drench Lede body. On ReviewKit's home page it is the closing call to action. Every other section stays on Night Desk.

**The One Selected Row Rule.** An output panel (evidence, report) marks at most one row as selected, the row that carries the proof, the way the TUI marks its cursor row: `tui-selected` fill, white value, `tui-selected-muted` term. The terminal capture is exempt: it shows whatever the TUI itself selected.

## Typography

**Body and Display Font:** Geist (variable, 100 to 900, self-hosted woff2, with ui-sans-serif and system-ui fallbacks), set with stylistic set `ss01` on. One family carries headings and prose; hierarchy comes from size, weight 600 and negative tracking, not a second face.

**Mono Font:** Geist Mono (with ui-monospace, DejaVu Sans Mono, Menlo fallbacks), at 0.92em of its context. It is reserved for commands, file paths, keys, report metadata and captured terminal output.

### Hierarchy
- **Display** (600, `clamp(2.5rem, 1.6rem + 3.6vw, 4.5rem)`, line-height 1.04, -0.035em, max 16ch, balanced): the single page headline.
- **Headline** (600, `clamp(1.75rem, 1.3rem + 1.6vw, 2.5rem)`, 1.12, -0.025em, balanced): section headings.
- **Title** (600, 1.375rem, 1.25, -0.015em): sub-section headings and named items (the two questions, levels).
- **Subtitle** (600, 1.125rem, 1.35, -0.01em): panel headings, table captions, small group headings; also the wordmark.
- **Lede** (400, 1.125rem, 1.55, max 40 to 44rem, `text-wrap: pretty`): the paragraph under a headline, in Graphite. The closing section's lede drops to 1rem.
- **Body** (400, 1rem, 1.6): prose, held to 68ch where it runs long.
- **Label** (500, 0.875rem): nav links, Copy buttons, title bars, tags, captions, notes, table headers. Buttons use the same weight at 1rem.
- **Mono** (Geist Mono, 0.92em; 0.82rem for metadata in title bars and definition terms): commands, paths, output.

### Named Rules
**The Mono Means Real Rule.** Geist Mono marks text a machine reads or printed: a command, a path, a key, a line of output. Never use it for page headings, page UI labels or decoration; inside an output panel, mono marks the output's own fields.

**The One Family Rule.** Headings and prose share Geist. Build hierarchy with size, weight 600 and tracking; don't add a display face.

## Layout

A single centred column (`wrap`, 72rem max) with 1.5rem gutters each side. The nav is sticky and 4rem tall. Sections stack with `clamp(4.5rem, 9vw, 7rem)` vertical padding and a Soft Hairline rule between them; a section head is capped at 44rem with `clamp(2.25rem, 4vw, 3.25rem)` beneath it. The closing section is taller (`clamp(5rem, 10vw, 8rem)`) and, as the drench, runs its colour the full viewport width with no rule above it.

The hero is centred and short: the headline, a one-line lede, the install block (max 52rem), the action pair and a one-line note, with `clamp(4rem, 9vw, 7.5rem)` above and `clamp(3rem, 6vw, 4.5rem)` below. The longer explanation of how ReviewKit works opens the "How it works" section instead.

Two-column bands use asymmetric splits (7fr / 5fr and 5fr / 7fr) with `clamp(1.5rem, 4vw, 3.5rem)` gaps; three-column bands use equal columns. Hairline grids are made with a 1px gap over a Soft Hairline background, not per-cell borders. Long prose holds a 68ch measure.

Breakpoints: at 60rem, multi-column bands collapse to one column; at 44rem, the nav keeps only its last link, the two-cell split stacks, evidence rows stack term over value, buttons go full width and code blocks wrap.

### Named Rules
**The Short Hero Rule.** The hero carries only the claim (the headline), the one-line mechanism (the lede) and the install, followed by its two buttons and a one-line note. Anything that explains goes to the top of the next section.

## Elevation & Depth

Flat by default: depth is tonal (ground, Raised Panel, Inset Chip, TUI Ground) and drawn with hairlines. Shadows appear only on blocks that stand in for a terminal, where a soft ambient drop lifts them off the page.

**Shadow Vocabulary:**
- **Install lift** (`0 24px 48px -24px oklch(0 0 0 / 0.6)`): the install block on the page ground.
- **Drench lift** (`0 30px 60px -28px oklch(0 0 0 / 0.5)`): the install block on the drenched section, a neutral shadow (never a purple glow), with its border darkened to black at 35%.
- **Terminal lift** (`0 30px 60px -30px oklch(0 0 0 / 0.7)`): the full terminal capture.

The nav is the one translucent layer: ground at 86% with `saturate(140%) blur(10px)`.

### Named Rules
**The Terminals Float Rule.** Only command and terminal blocks cast shadows, and only the soft negative-spread drops above. Panels, cards, buttons and tables stay flat.

## Shapes

Gently rounded, three radii. Panels and blocks use 12px (`radius`); controls (buttons, the Copy button) and the verdict box use 9px (`control`); inline code, keys and the "Sample data" pill use 5px (`inline`). The focus ring rounds to 5px. Every container and key has a uniform 1px border. Category marks are 0.55rem circles. Panels clip their contents (`overflow: hidden`) so filled title bars and selected rows meet the rounded edge.

## Components

### Buttons
Two kinds, one height (2.75rem), 9px corners, 1rem Geist at 500, a 0.2s transition on the shared ease, and a 1px press (`translateY(1px)`) on active.
- **Primary:** Signal Lavender fill, On Lavender text; hover lifts the fill to Signal Lavender, Lifted. One per action group, for the page's main action. It is the only lavender fill on the page.
- **Secondary:** Inset Chip fill, Hairline border, Paper White text; hover brightens the border to Slate.
- **Focus:** the global 2px Signal Lavender outline, 3px offset.
- **On the drench:** the primary turns white with TUI Ground text (hover to Drench Lede); the secondary is black at 18% with a white-at-35% border and white text (hover to black at 30% and a solid white border); the focus ring turns white.

### Copy button
A label button (0.875rem, 500, 9px corners) in an install block's title bar: transparent, outlined in Signal Lavender, Lifted at 35%, TUI Selected Muted text, 14px outline icon. Hover fills it with TUI Selected Row and turns text white and the border solid lilac. After a copy it reads "Copied" for 2.2s, with text and border in Pass Green; if the clipboard is blocked, it selects the command and reads "Press Ctrl+C". It is hidden without JavaScript, and every result is also announced through a polite live region.

### Output surfaces
Every block that stands in for output shares one dress: a TUI Border (1px) edge, 12px corners, and a title bar filled with TUI Pill in TUI Selected Muted text at 0.875rem, with no hairline under it. The body is TUI Ground for terminal-like blocks (install, terminal capture) and Raised Panel for structured output (evidence, report).

### Install block
An output surface on TUI Ground with the install lift, max 52rem. The title bar names what the block does in a word or two ("Install") and holds the Copy button. Commands are Geist Mono at 0.9rem, line-height 1.7, in Paper White, with a Slate, unselectable `$` prompt so a manual selection copies only the commands.

### Terminal capture
An output surface on TUI Ground with the terminal lift. The title bar names the screen in mono and, when the data is invented, carries a "Sample data" pill (5px corners, lilac border at 35%). The capture is set as text in Geist Mono at `clamp(0.62rem, 0.2rem + 0.9vw, 1rem)` with line-height 1.38, coloured with the full `tui-*` palette (accent, muted, border, pill, selected row, good tone, and the wordmark's lavender-to-pink). Exposed to assistive tech as one image with a plain-language label. Keep every line to one character per cell: no glyphs that fall back to a wider font.

### Evidence panel
An output surface on Raised Panel, no shadow, with a caption bar (source on the left, file name on the right). The body is a definition list: Slate mono terms against Paper White values in an 8.5rem / 1fr grid, Soft Hairline between rows. The caption bar itself says where the excerpt came from.

### Selected row
The one row in a panel that carries the proof (in the evidence panel, "Tests … detect the change on revert") is selected, as the TUI marks its cursor row: TUI Selected Row fill to the panel's edges, no divider under it, the term in TUI Selected Muted, the value and its highlighted phrase in white, the phrase at 600.

### Report panel
An output surface on Raised Panel, no shadow. The title bar is mono (file path on the left, "excerpt" on the right); the body (`clamp(1.25rem, 3vw, 1.75rem)` padding) holds the verdict and findings; a Slate footer under a Soft Hairline says where the excerpt came from.

### Finding
Inside a report panel: a Soft Hairline above, then the category tag (dot plus name in the category colour, 0.875rem, 500), a 1rem semibold heading, and a definition list (What happens, Evidence, Why, Fix) with Paper White terms at 0.875rem and Graphite descriptions at 0.92rem. Evidence paths are inline code.

### Verdict
An Inset Chip box (9px, Soft Hairline border) holding a mono row of category counts with their dots, then the one-line verdict with its key phrase in Paper White. The dot row is hidden from assistive tech and repeated as screen-reader text.

### Categories table
Borderless table, left-aligned, Soft Hairline row rules, Slate header labels at 0.875rem, row headers semibold with their dot, cells in Graphite.

### Inline code and keys
Inline code: Inset Chip, Soft Hairline border, 5px corners, no wrapping. Keys: TUI Pill fill, TUI Selected Muted text, a uniform 1px TUI Border edge, 5px corners, centred, 0.85em, minimum 1.6em wide.

### Drenched close
The page's one drenched section: TUI Selected Row from edge to edge, centred, `clamp(5rem, 10vw, 8rem)` tall. Headline in white, a 1rem lede in Drench Lede; inline code and keys inside it sit on black at 22% with a white-at-28% border and white text. It repeats the install block (TUI Ground, darkened border, drench lift) and the action pair in their drench variants, with a white focus ring.

### Navigation
Sticky, 4rem, translucent ground with blur and a Soft Hairline bottom edge. A text wordmark (Subtitle, Paper White) on the left; links in Graphite at 0.875rem, turning Paper White on hover, no underline.

### Links
Signal Lavender with a 1px underline at 0.2em offset; hover to Signal Lavender, Lifted. Links in nav and footer drop the underline and use the text tones instead.

## Do's and Don'ts

### Do:
- **Do** prove claims with real ReviewKit output (a report excerpt, a terminal capture) and caption where it came from.
- **Do** keep Geist Mono for commands, paths, keys and output only; everything else is Geist.
- **Do** keep lavender (`accent`) for links, focus, selection and the primary button's fill, the four category colours for findings, always paired with the category's name, and green (`good`) for a passed check.
- **Do** dress every output surface the same way: a `tui-border` edge, a `tui-pill` title bar in `tui-selected-muted` text, and a `tui-ground` or `surface` body.
- **Do** keep the hero to the claim, the one-line mechanism and the install; move any explanation into the next section.
- **Do** separate surfaces with tone and 1px hairlines (`line`, `line-soft`); reserve shadows for command and terminal blocks.
- **Do** use the three radii as they stand: 12px panels, 9px controls, 5px inline code and keys.
- **Do** keep prose at a 68ch measure and use Slate (`text-3`) as the dimmest text.
- **Do** make every command block copyable without JavaScript: unselectable prompts, plain text in a `pre`.
- **Do** run state changes on the shared ease (`cubic-bezier(0.16, 1, 0.3, 1)`) at 0.2s, and gate any entrance motion behind `prefers-reduced-motion: no-preference`.

### Don't:
- **Don't** add sparkles, glow, gradient halos or a row of three icon cards; that is the AI-review hype page this world refuses.
- **Don't** add decorative icons or illustration; glyphs appear only inside real captured output.
- **Don't** use a category colour as a fill, a background tint or decoration, or let it replace the category's name.
- **Don't** add a second accent hue, or use lavender (`accent`) on anything that is not a link, focus, the selection or the primary button's fill; the `tui-*` purples dress output surfaces (including controls in their title bars) and the drench, never a link.
- **Don't** drench more than one section per page.
- **Don't** select more than one row per output panel; the terminal capture keeps the TUI's own selections.
- **Don't** put shadows on panels, cards, buttons or tables.
- **Don't** set page headings, navigation or buttons in mono, and don't add kickers or eyebrows above headings.
- **Don't** invent screenshots, testimonials or numbers; use a real capture or a real report excerpt, or nothing.
