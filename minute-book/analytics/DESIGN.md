---
name: OpenTin Workspace
description: One private working room for OpenTin's numbers and email, where every figure says where it came from.
colors:
  rail: "#07111f"
  rail-hover: "#111d31"
  rail-active: "#1b2a6b"
  rail-ink: "#a9b3c5"
  rail-ink-strong: "#ffffff"
  rail-muted: "#8390a6"
  rail-line: "rgba(255, 255, 255, 0.08)"
  paper: "#f3f5fa"
  sheet: "#ffffff"
  sheet-2: "#f7f8fb"
  sheet-3: "#eef1f6"
  line: "#e2e6ee"
  line-strong: "#cdd3df"
  ink: "#07111f"
  ink-2: "#344055"
  muted: "#5b6678"
  faint: "#8a94a6"
  accent: "#2f43f5"
  accent-hover: "#2233d8"
  accent-ink: "#2233d8"
  accent-wash: "#ebedfe"
  accent-wash-2: "#dfe2fd"
  on-accent: "#ffffff"
  good: "#0a7a4f"
  good-wash: "#e3f3eb"
  bad: "#b42318"
  bad-wash: "#fdeceb"
  warn: "#8a5100"
  warn-wash: "#fff2d9"
  warn-line: "#f0c674"
  series: "#2f43f5"
  series-soft: "#c9cffc"
  grid: "#e8ebf1"
  baseline: "#c3c9d6"
  tip-bg: "#07111f"
  tip-ink: "#ffffff"
typography:
  display:
    fontFamily: "Inter, Segoe UI Variable Text, Segoe UI, ui-sans-serif, system-ui, -apple-system, sans-serif"
    fontSize: "34px"
    fontWeight: 700
    lineHeight: 1
    letterSpacing: "-0.03em"
    fontFeature: "tnum"
  headline:
    fontFamily: "Inter, Segoe UI Variable Text, Segoe UI, ui-sans-serif, system-ui, -apple-system, sans-serif"
    fontSize: "28px"
    fontWeight: 700
    lineHeight: 1.15
    letterSpacing: "-0.025em"
  title:
    fontFamily: "Inter, Segoe UI Variable Text, Segoe UI, ui-sans-serif, system-ui, -apple-system, sans-serif"
    fontSize: "17px"
    fontWeight: 700
    letterSpacing: "-0.01em"
  title-sheet:
    fontFamily: "Inter, Segoe UI Variable Text, Segoe UI, ui-sans-serif, system-ui, -apple-system, sans-serif"
    fontSize: "15px"
    fontWeight: 650
    letterSpacing: "-0.005em"
  body-lead:
    fontFamily: "Inter, Segoe UI Variable Text, Segoe UI, ui-sans-serif, system-ui, -apple-system, sans-serif"
    fontSize: "15px"
    fontWeight: 400
    lineHeight: 1.5
  body:
    fontFamily: "Inter, Segoe UI Variable Text, Segoe UI, ui-sans-serif, system-ui, -apple-system, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: "Inter, Segoe UI Variable Text, Segoe UI, ui-sans-serif, system-ui, -apple-system, sans-serif"
    fontSize: "13px"
    fontWeight: 600
  caption:
    fontFamily: "Inter, Segoe UI Variable Text, Segoe UI, ui-sans-serif, system-ui, -apple-system, sans-serif"
    fontSize: "12px"
    fontWeight: 400
  mono:
    fontFamily: "ui-monospace, Cascadia Mono, Consolas, monospace"
    fontSize: "0.92em"
rounded:
  radius-s: "8px"
  inset: "10px"
  radius: "12px"
  pill: "999px"
spacing:
  band-gap: "14px"
  sheet-x: "18px"
  section-gap: "18px"
  gutter: "28px"
  gutter-phone: "16px"
components:
  button:
    backgroundColor: "{colors.sheet}"
    textColor: "{colors.ink}"
    rounded: "{rounded.radius-s}"
    padding: "6px 13px"
    height: "34px"
  button-hover:
    backgroundColor: "{colors.sheet-2}"
    textColor: "{colors.ink}"
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.on-accent}"
    rounded: "{rounded.radius-s}"
    padding: "6px 13px"
    height: "34px"
  button-primary-hover:
    backgroundColor: "{colors.accent-hover}"
    textColor: "{colors.on-accent}"
  button-quiet:
    backgroundColor: "transparent"
    textColor: "{colors.accent-ink}"
    rounded: "{rounded.radius-s}"
  button-quiet-hover:
    backgroundColor: "{colors.accent-wash}"
    textColor: "{colors.accent-ink}"
  button-danger:
    backgroundColor: "{colors.sheet}"
    textColor: "{colors.bad}"
    rounded: "{rounded.radius-s}"
  button-danger-hover:
    backgroundColor: "{colors.bad-wash}"
    textColor: "{colors.bad}"
  button-small:
    padding: "3px 9px"
    height: "28px"
  input:
    backgroundColor: "{colors.sheet}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.radius-s}"
    padding: "7px 10px"
  input-error:
    backgroundColor: "{colors.warn-wash}"
    textColor: "{colors.ink}"
  range-switch:
    backgroundColor: "{colors.sheet}"
    rounded: "{rounded.inset}"
    padding: "3px"
  range-switch-on:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.sheet}"
    rounded: "7px"
    padding: "5px 12px"
  rail-link:
    backgroundColor: "transparent"
    textColor: "{colors.rail-ink}"
    rounded: "{rounded.radius-s}"
    padding: "7px 10px"
  rail-link-hover:
    backgroundColor: "{colors.rail-hover}"
    textColor: "{colors.rail-ink-strong}"
  rail-link-active:
    backgroundColor: "{colors.rail-active}"
    textColor: "{colors.rail-ink-strong}"
  sheet:
    backgroundColor: "{colors.sheet}"
    rounded: "{rounded.radius}"
    padding: "16px 18px"
  tile:
    backgroundColor: "{colors.sheet}"
    textColor: "{colors.ink}"
    typography: "{typography.display}"
    rounded: "{rounded.radius}"
    padding: "16px 18px 14px"
  tile-ink:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.rail-ink-strong}"
    rounded: "{rounded.radius}"
  tile-unavailable:
    backgroundColor: "{colors.sheet-2}"
    textColor: "{colors.faint}"
    rounded: "{rounded.radius}"
  badge:
    backgroundColor: "{colors.sheet-3}"
    textColor: "{colors.ink-2}"
    rounded: "{rounded.pill}"
    padding: "4px 8px"
  badge-good:
    backgroundColor: "{colors.good-wash}"
    textColor: "{colors.good}"
  badge-bad:
    backgroundColor: "{colors.bad-wash}"
    textColor: "{colors.bad}"
  badge-warn:
    backgroundColor: "{colors.warn-wash}"
    textColor: "{colors.warn}"
  badge-accent:
    backgroundColor: "{colors.accent-wash}"
    textColor: "{colors.accent-ink}"
  tooltip:
    backgroundColor: "{colors.tip-bg}"
    textColor: "{colors.tip-ink}"
    rounded: "{rounded.radius-s}"
    padding: "7px 10px"
---

# Design System: OpenTin Workspace

## Overview

**Creative North Star: "The Ruled Ledger"**

The Workspace is a working room, not a showroom. A dark ink rail and ink top bar frame a cool paper floor, and the work sits on white sheets divided by 1px hairlines, the way a ledger is ruled. OpenTin's own two colours (ink and blue) carry the identity; everything else is quiet grey so that the few signal colours read instantly. It is dense on purpose: Abdullah should read what moved and what is missing in one glance at a laptop screen.

Truth is a visual feature here. Every figure carries a small provenance line (a coloured dot for the method, then the source and date), and a missing figure keeps its exact slot in the grid: same tile, same header, same footer, with a plain sentence saying why it is missing and how to fix it. Nothing collapses, nothing shows a fake zero. The one irreversible act in the product, a real email send, is the only place the interface turns loud: it arms in red as the word SEND is typed.

Light and dark themes are both first class. The rail and top bar stay ink in both. In dark mode the paper goes near-black, the blue lightens to stay legible, and the one inverted KPI tile flips to a light sheet with ink figures so it still stands out.

**Key Characteristics:**
- Ink rail and ink top bar; cool paper floor; white sheets on 1px hairlines.
- One blue, used only for actions, selection and the single data series.
- Green and red say good or bad; amber only means "needs a person".
- Inter (self-hosted variable font) everywhere, with tabular numerals wherever numbers live.
- Authored line icons (24-unit grid, 1.75 stroke, round caps), inline SVG.
- Missing data keeps the same anatomy as present data.

## Colors

A cool ink-and-paper neutral set with one saturated OpenTin blue and three small signal colours, each with a pale wash for backgrounds.

### Primary
- **OpenTin Blue** (accent): primary buttons, the Create button, focus rings, the text caret, links (as the deeper accent-ink), the current tab underline, selected flow paths, meters and timeline dots. Blue Hover / Blue Ink is the deeper blue for hovered buttons and for blue text on white.
- **Blue Wash** (accent-wash, accent-wash-2): soft backgrounds behind blue icons (menu items, action numbers, empty states, the rules notice), the text selection colour and the 3px input focus halo.
- **Data Series Blue** (series): the single data series in every chart and ranked bar. Series Soft is the "before" or muted comparison bar.

### Secondary
- **Good Green** (good, good-wash): a number that moved the right way, a check that passes, a connected source, a finished gate step.
- **Bad Red** (bad, bad-wash): a number that moved the wrong way, a check that blocks, an over-limit counter, the danger button, and the armed fill of the real-send button.

### Tertiary
- **Needs-a-Person Amber** (warn, warn-wash, warn-line): only for things a person has to act on: a field with a problem, a source not connected, a gate step still open, an automation node with an issue, the amber rail status dot.

### Neutral
- **Ledger Ink** (ink, rail, tip-bg): main text, the rail and top bar, the inverted KPI tile, the "on" state of the range switch, tooltips.
- **Rail Hover / Rail Active** (rail-hover, rail-active): hovered and current links in the rail; rail-active is a deep blue-ink.
- **Rail Text** (rail-ink, rail-ink-strong, rail-muted, rail-line): text, strong text, group headings and dividers on the rail and top bar.
- **Cool Paper** (paper): the page floor behind sheets.
- **Sheet White** (sheet, sheet-2, sheet-3): sheet surfaces; sheet-2 is hover rows, table headers and unavailable tiles; sheet-3 is tracks, chip backgrounds and hover in menus.
- **Hairline** (line, line-strong, grid, baseline): 1px rules between rows and around sheets; line-strong for input and button borders; grid and baseline for chart gridlines.
- **Second Ink / Muted / Faint** (ink-2, muted, faint): secondary text, supporting text, and faint for placeholders, icons, hover borders and large "No figure yet" text only.

**Dark theme values** (from `prefers-color-scheme: dark` or a saved choice): paper #0a1019, sheet #111925, sheet-2 #0e1520, sheet-3 #18212f, line #1f2937, line-strong #2c3747, ink #edf0f6, ink-2 #c4cbd7, muted #99a3b5, faint #808b9e, accent and series #7d8bff, accent-hover #98a3ff, accent-ink #a8b1ff, on-accent #07111f, good #45d095, bad #ff8f84, warn #f3c46b (washes become 12% tints of those), tooltips flip to #edf0f6 with ink text, rail #050a13.

**Fixed rail literals.** Because the rail and top bar are ink in both themes, a few values on them are fixed rather than themed: the light focus ring and active icon (#b9c1ff), the Create button's blue (#2f43f5, hover #4456ff), the rail status dot (#f3c46b amber while a source is missing, #45d095 green when all report), and the brand mark (#2f43f5 square with a white ring).

### Named Rules
**The One Blue Rule.** Blue means "you can act here", "this is selected", or "this is the data". It is never decoration, never a heading colour, never a second chart series.

**The Three Signals Rule.** Green and red only say which way something went (a change, a pass, a block). Amber only means "needs a person". Red has one extra job: it arms the one irreversible button, the real send.

## Typography

**Display Font:** Inter, self-hosted variable (weights 100 to 900, OFL licence beside the file), with Segoe UI Variable Text, Segoe UI and the system sans as fallbacks.
**Body Font:** Inter (same file).
**Label/Mono Font:** ui-monospace, Cascadia Mono, Consolas; only for code, DNS records and the typed SEND word.

**Character:** One neutral, highly legible face doing everything, tightened slightly at large sizes so figures feel solid. Hierarchy comes from size and weight (400, 500, 600, 650, 700), not from extra families.

### Hierarchy
- **Display** (700, 34px, line-height 1, -0.03em): KPI tile figures. Before/after figures use the same voice at 32px.
- **Headline** (700, 28px, line-height 1.15, -0.025em, balanced wrap): the page title. 24px on phones.
- **Title** (700, 17px, -0.01em): section headings between sheets. Sheet titles use 650 at 15px.
- **Body lead** (400, 15px): the one-sentence plain summary under the page title, max 62ch.
- **Body** (400, 14px, line-height 1.5): base text. Most sheet content runs 13 to 13.5px; long text is capped at 60 to 72ch.
- **Label** (600, 13px): form labels, tile names, table headers (12px, muted).
- **Caption** (400, 12 to 12.5px): provenance lines, hints, meta rows, chart ticks (11px).

### Named Rules
**The Tabular Figures Rule.** Every place numbers live (tables, tiles, ranked values, counters, chart ticks, timestamps) uses tabular numerals so columns line up and figures don't jitter.

**The Sentence Case Rule.** Labels, headings, group names and buttons are sentence case at normal tracking. Wide uppercase tracking appears only in the typed SEND confirmation word, where it reads as a typed code, not a heading.

## Layout

A fixed app shell: a 248px ink rail on the left, then a frame with a sticky 56px ink top bar (breadcrumb, search, Create menu, theme switch), a page head (title and summary on the left, range switch, refresh and reporting window on the right) and the content column.

Spacing rhythm: page gutter 28px (16px on phones); 18px between sheets and in two- and three-column layouts; 14px between KPI tiles and connection cards; sheets pad 16 to 18px. Common grids: a 4-up KPI band (also 3-up and 2-up), a 2/3 plus 1/3 split, halves, thirds, and auto-fill card grids (cards at least 250 to 320px).

Responsive steps:
- **Under 1240px:** thirds become halves; the email editor stacks.
- **Under 1080px:** the rail shrinks to a 68px icon column with tooltips; group names and counts hide.
- **Under 900px:** the KPI band goes 2-up; splits and halves stack.
- **Under 760px:** the rail becomes a horizontal, scrollable, labelled nav strip at the top; the top bar wraps and search goes full width; every band and form grid is one column; tiles drop their minimum height. Works at 375px.

### Named Rules
**The Same Slot Rule.** A missing figure keeps its exact place and anatomy: same tile, same header, same footer, same row. State restyles the slot (paler sheet, faint text, a dashed note) but never changes the grid.

## Elevation & Depth

Mostly flat. Depth comes from tone (paper floor, white sheet, ink frame) and from 1px hairlines, not from shadows. Resting sheets and tiles carry a barely-there shadow in light mode and none in dark mode. A real shadow appears only on things that float above the page: the Create menu and the tooltip.

### Shadow Vocabulary
- **Rest** (`box-shadow: 0 1px 2px rgba(7, 17, 31, 0.05)`; none in dark): sheets, tiles, the range switch, flow nodes.
- **Float** (`box-shadow: 0 12px 32px -8px rgba(7, 17, 31, 0.22), 0 2px 6px rgba(7, 17, 31, 0.08)`; dark: `0 16px 40px -8px rgba(0, 0, 0, 0.6)`): the Create menu and tooltips only.

### Named Rules
**The Hairline Rule.** All division is by 1px rules: between rows, around sheets, above sheet footers. No coloured side borders, no heavy dividers. A coloured border only marks state on a whole element (an input in focus, a flow node on the chosen path or with an issue).

## Shapes

Gently rounded and consistent. Sheets, tiles, notices, the approval gate and flow nodes use 12px corners; buttons, inputs, menu items, rail links and small icon boxes use 8px; nested inner boxes (range switch track, missing-data note, editor blocks, inbox preview) use 10px; badges, source chips, counts and meters are full pills. Bars in charts and ranked lists have soft 2 to 5px ends. Dots (status, provenance, timeline) are true circles. The flow canvas carries a faint 18px dot grid; an empty funnel bar is a diagonal hatch; a missing-data note has a dashed border.

## Components

### Buttons
Compact and calm; one primary per area.
- **Shape:** gently rounded (8px), 34px tall (28px small), 13.5px semibold text, 16px icon with a 7px gap.
- **Default:** white sheet with a line-strong border and ink text; hover lightens to sheet-2 with a faint border; press nudges down half a pixel.
- **Primary:** OpenTin blue with white text; hover goes to the deeper blue.
- **Quiet:** no border or fill, blue text; hover gets a blue wash.
- **Danger:** red text on white; hover gets a red wash and red border.
- **Disabled:** 45% opacity, not-allowed cursor.
- **Focus:** a 2px blue outline offset 2px everywhere (light #b9c1ff on the ink frame).
- **Transitions:** colour, border and shadow over 150ms ease.

### Chips
- **Badges:** pill, 12px semibold, sheet-3 with ink-2 text by default; good, bad, warn, accent and ink variants use the matching wash and colour.
- **Source chips:** pill on white with a hairline border and a status dot (green connected, blue manual import, amber not connected).
- **Range switch:** a white segmented track (10px corners, 3px padding); the selected range is solid ink with white text.

### Cards / Containers
- **Corner Style:** 12px.
- **Background:** white sheet on cool paper.
- **Shadow Strategy:** Rest shadow only (see Elevation).
- **Border:** 1px hairline.
- **Internal Padding:** 16px 18px; the head carries a 15px title, a muted one-line definition and a provenance line; the foot is ruled off with a hairline and holds a "go further" link.

### Inputs / Fields
- **Style:** white, 1px line-strong border, 8px corners, 7px 10px padding, 14px text; labels 13px semibold above, hints 12px muted below.
- **Focus:** border turns blue with a 3px blue-wash halo; no outline.
- **Error:** amber border and amber wash, with an amber message: a field problem needs a person, so it is amber, not red.
- **Disabled:** inherits the browser's disabled state; gate inputs stay disabled until every check passes.

### Navigation
- **Rail:** ink background; links 13.5px with an 18px icon, 8px corners; hover is rail-hover with white text; the current page is a deep blue-ink fill, white semibold text and a light blue icon. Group headings are 11.5px semibold muted, sentence case. Counts sit in a translucent pill. The status card at the bottom says how many sources are reporting.
- **Top bar:** ink, with a breadcrumb (chevron separators, current page white and semibold), an ink search field with a Ctrl K hint, and the blue Create button opening a floating menu of three choices, each with a blue-wash icon box and a one-line description.
- **Tabs (email):** muted 13.5px semibold labels with an icon; the current tab is ink with a 2px blue underline.
- **Phone:** see Layout; the rail turns into a labelled horizontal strip.

### KPI Tile (signature)
A fixed three-row anatomy: name and info link, figure, and a footer ruled off with a hairline that holds the provenance line. Figures sit at the top of their row. Under the figure, the change line uses green up or red down arrows only when the direction is good or bad; otherwise ink-2.
- **Inverted tile:** the first tile in a band can be inverted to solid ink with white figures and light grey labels (#b8c1d3). In dark mode it flips to a light sheet (#edf0f6) with ink figures and #344055 labels, and its green and red return to the light-theme values.
- **Unavailable tile:** sheet-2, no shadow, "No figure yet" in faint 21px, a one-line reason and a "Why, and how to fix it" disclosure; the footer names the source.

### Missing-Data Note
A sheet-2 box with a dashed line-strong border and 10px corners: a crossed-circle icon, a 14.5px summary, and three plain facts (what's wrong, how to fix, where it comes from).

### Charts and Ranked Lists
Inline SVG built on the server. One blue series; gridlines in the grid colour, the zero line in baseline; 11px muted tabular ticks. Hovering a column dims the others to 32% opacity. Milestone markers are dashed ink lines with a small ring. Line charts carry a 10% blue area and a 2px line. Ranked rows are a number, label, value, share and a 6px blue bar; funnel bars are 10px. Every chart and row is keyboard focusable and has a "View as table" disclosure.

### Approval Gate (signature)
An ink-headed panel with a lock icon, a numbered checklist (green tick when done, amber number when blocked), an Approve checkbox and a mono field for the word SEND. The send button starts grey; a red fill grows from left to right as the word is typed (260ms, cubic-bezier(0.16, 1, 0.3, 1)) and the text turns white when fully armed.

### Tooltip
Ink panel (light in dark mode), 12.5px text, 8px corners, Float shadow, strong figure at 15px.

### Icons
One authored set of 24-unit line icons, 1.75 stroke, round caps and joins, drawn as inline SVG that inherits the text colour. Sizes 14, 18 and 22px. No icon fonts, no images, no network.

## Do's and Don'ts

### Do:
- **Do** use OpenTin blue only for actions, selection, focus and the single data series.
- **Do** put a provenance line (method dot, source, date) on every figure.
- **Do** keep a missing figure in its own slot with the same anatomy, a plain reason and how to fix it.
- **Do** use amber for anything that needs a person, and green or red only for which way something went.
- **Do** divide with 1px hairlines and keep resting surfaces flat.
- **Do** use tabular numerals wherever numbers appear.
- **Do** check both themes; the rail stays ink in both and the inverted tile flips to a light sheet in dark mode.
- **Do** keep text sentence case and in plain language, with long lines capped around 60 to 72ch.

### Don't:
- **Don't** show a zero, a placeholder number or a sample figure where real data is missing.
- **Don't** build icon-heading-text card grids or other generic SaaS card soup.
- **Don't** use decorative gradient fills; the only patterned fills are the flow canvas dot grid and the hatch on an empty funnel bar.
- **Don't** add coloured side borders or use colour to decorate a heading.
- **Don't** add a second chart colour or use green and red for anything but direction and pass or block.
- **Don't** use red for errors a person can fix in a form; that is amber.
- **Don't** use the faint grey for small body text; it is for placeholders, icons, borders and large type only.
- **Don't** add a second typeface, an icon font or any asset loaded from the network.
