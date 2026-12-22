# Design

Direction for the owner dashboard in this folder. The reference is the
[shadcn/ui dashboard example](https://ui.shadcn.com/examples/dashboard), chosen by the project owner and measured in
the browser. Components come from shadcn/ui; change tokens and composition before you write a new component.

Dial: ENERGY 1 / RHYTHM 2 / MOTION 1. The owner opens this to check or change one thing and leave.

## Tokens

The values live in `src/index.css`.

| What | Value | Why |
| --- | --- | --- |
| Palette | Neutral greys, black (light) or near-white (dark) for the main action | Status and the main action are the only things that stand out |
| Accent | `--brand` `#f1ba52` with `#292010` on it, from the favicon | Marks the gateway itself and the page you are on, and nothing else |
| Status | Green, amber and red icon in a neutral badge, always with a word | Color is never the only signal |
| Type | Geist 14/20 for text, 16/24 medium for page and card titles, 30/36 semibold for the numbers on Overview | From the reference; its figures stay readable in dense tables |
| Mono | System monospace, only for text that an agent or a shell reads: tool names, URLs, commands | Shows what must be copied exactly |
| Radius | 14 px cards, 10 px tables and buttons, 8 px menu rows, round only for badges | Larger containers get larger corners |
| Shadow | `shadow-xs` on cards; menus and dialogs lift above the page | Elevation means "above the page" |
| Spacing | 24 px page and card padding (16 px on phones), 16 px between cards, 24 px between sections | From the reference |

## Layout

- The sidebar is 256 px, with a 48 px header row that lines up with the page header. It groups pages by job: sources,
  access, instance. Guide, settings, theme and logout sit at the bottom.
- The page header holds the only `h1` and the emergency stop. A row below it says what the page is for and holds its
  actions. One filled button per page.
- The tour is a small panel that opens real pages one by one. It never starts by itself and never blocks the page.
- Lists are tables with a grey header row. Put the column that decides the next action early.
- Overview answers two questions: are my agents working, and does anything need me? Servers with a problem come first.

## Rules

- Show measured numbers only. A change against an earlier period names that period, and is left out when the audit log
  does not reach back that far.
- Every list has a loading, an empty and an error state. The empty state names the next step.
- Controls are at least 44 px high on touch screens.
- Motion is limited to hover, menus and progress, and stops when the system asks for reduced motion.
- Icons name a thing (server, key, terminal). No robots, sparkles or decorative arrows.
- Write plain sentences. No em dashes, slogans or invented examples that look like real data.

## Left out of the reference

The trend badges with invented figures, the drag handles, column picker and user card: this product has no data or
action behind them.
