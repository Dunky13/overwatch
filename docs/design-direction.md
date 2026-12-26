# Design direction (owner feedback 2026-12-14)

> "Current screenshots are too text heavy. Hard to understand and interpret."

Inspiration: the fleet dashboards shown in https://youtu.be/Wr4er9npv5c (≈ 08:30–16:20). We adopt
their **principles**, not their look: Overwatch keeps its own name, palette, and glyphs.

## Finding your way (owner request 2026-12-22: "significantly easier to use", also on a phone)

These come first where they differ from the older principles below.

- **Five areas, the same everywhere:** Home, Homelab, Machines, Code, Tools. Top bar on desktop, bottom bar on phones, and a
  strip with the pages of the current area. `apps/web/src/nav.ts` is the only map; the bars, the strip and search read it.
- **Problems first.** Home opens with one sentence and the list of what needs you, each with its explanation in view. Numbers
  come after. A page starts with KPIs only when they say something its content does not.
- **One row per kind of loose end.** Uncommitted work, branches never pushed, projects without a remote and failed agent jobs
  come by the dozen; Home shows each kind once and links to the list. A cancelled job is not a failure.
- **Home answers "what is going on, where?"** What needs you, then what runs now and on which machine, then what finished in the
  last day and how. Numbers come last.
- **Off on purpose is not a problem.** A machine the cluster took out of service before it went silent is "switched off on purpose",
  everywhere. A machine that just vanished is "not responding".
- **Home fixes what it can.** When one action solves an item, its row has the button. A tap asks one question with what will happen and
  its warnings, a second starts it, and the row shows how it goes. `apps/web/src/fixRow.tsx` lists these items.
- **One problem, one button.** When a single action solves it, the other ways move under a fold.
- **A problem opens at the problem.** Its link carries the item (`/cluster?pod=…`, `/projects?repo=…`, `/storage?disk=…`), and the page marks
  that row and scrolls to it (`useLinkedRow`). On a page, what is broken stands first.
- **A thing stands in one list.** `/homelab` lists every container once, `/hosts` every machine and `/projects` every project:
  what needs you first, with everything wrong with it in words and at most one button. What shows a part or another side of
  those things (updates, disks, uncommitted) is a filter under the title with an address of its own, not a page with a list of
  its own. `containers.ts`, `machines.ts` and `projects.ts` in `apps/web/src` decide what needs you, for the list, its counts and
  the strip.
- **A loose end stands with its own thing.** Uncommitted work and a failed agent job are about a project, not about the machine it is on.
- **Notes do not ask for you.** Most projects have a branch that was never pushed: under Projects that is "worth a look".
- **A name is a link.** A machine, project or container that has a page opens it wherever it is named (`links.tsx`). A name without
  a page stays plain text.
- **One problem, one look.** Red and ■ is what Home calls urgent, amber and ▲ what needs a look, on every page. Waiting in a queue is
  neither. A kind of thing never has a check mark as its icon.
- **Numbers agree.** A count on Home is the count on the page it opens.
- **Judge a page with real data.** Demo data hid that Home listed 110 items.
- **A thing has a page.** Everything about one container (state, updates, backup, who can open it, notices, actions) is on
  `/homelab/guests/:vmid`, and what could not be checked says so instead of looking fine. Everything about one project (loose
  ends, agents, jobs, CI, where it is checked out, cost) is on `/projects?host=&path=`, which every link to a project opens.
- **A machine's page answers three questions first** (`/hosts/:id`): is it all right (its rows from Home, with what to do about them),
  what is it doing, what lives on it. Its numbers over time and everything it reports come after.
- **A row that opens something opens anywhere you tap it,** and has a chevron (`.row-open`). Links and buttons inside it keep their own
  target. A number at the top of a page opens what it counts, and has a chevron too.
- **Colour says how it is doing.** Red, orange, amber and green are never used for *which* machine it is.
- **The demo must hold together and can be used.** What one page says holds on the next (`demo.test.ts`), and its buttons run in practice mode.
- **A project is its remote.** Its page covers the worktrees and the clones on other machines with the same git remote. Agent
  jobs report only a name: one that two repositories on a machine share is left out, and the page says so.
- **Search goes anywhere** (`⌘K`, `/`, or the button): containers, machines, projects, sites, pages and common tasks.
- **A problem has its fix next to it**, or says where to fix it.
- **A plan keeps its place.** Reviewing a plan shows only the plan, with a way back to where it was opened.
- **Plain words:** container, machine, uncommitted. Technical requests sit behind "Technical details".
- **Phones:** rows instead of cards, nothing important in a tooltip, 44 px targets, 16 px fields (iOS zooms in below that).

## Principles

1. **Numbers over words.** A KPI row, where a page has one, holds 3–4 KPIs: a tiny label with icon,
   one **big numeral** (≈ 40 px, tabular, unit in small muted text, e.g. `13 / 13`, `421.2 GiB`),
   one short muted caption (`5 running · 29 queued`), and a mini glyph on the right that encodes the
   same value visually: a **segment meter** (one tick per host/worker, lit = healthy) or a **ring
   gauge** (fraction used/free). The glyph must be readable without reading the number.
2. **One hero visual per page**, chosen for the question the page answers: bar chart of activity
   over time, horizontal capacity bars, or a flow diagram. Not a grid of identical cards.
3. **Attention is a compact list, not cards.** One line per item: small category icon, short
   sentence (`vega / · 12 GiB free`), chevron. Count in the header corner. Severity by icon colour,
   no badge pills. It sits beside the hero visual on desktop, under it on mobile.
4. **Entity identity.** Every host (and forge, integration) gets a stable colour (blue, violet, orchid or cyan, `--id1` to `--id4`) + glyph
   (deterministic from its name, user-overridable later). The same colour is used in every chart,
   bar, ribbon and list, so you recognise `vega` everywhere without reading.
5. **Rows over cards for collections.** Services/integrations as table rows: name (+ external
   link), status dot + word (`Ready`), one key number with unit, one secondary link, age (`24s ago`),
   chevron. Projects, hosts, threads the same.
6. **Inline progress rows** for anything partial: `Cluster  ▬▬▬▬▬▬░░░  7 / 9 nodes ready ›`.
7. **Calm canvas.** Near-black background (light theme equivalent), generous whitespace, centred
   content column (max ≈ 1080 px), top bar with the areas, `● Live` and search. The theme is in Settings. Monospace only for small metadata
   captions and numbers in tables. Gridlines faint (25/50/75 %).
8. **Text is secondary detail.** Explanations, paths and raw values go into the drill-down page or
   a `title`/hover, never into the overview.

## Page mapping

| Page | KPIs | Hero visual | Secondary |
|---|---|---|---|
| Home | Tiles beside the list: machines, containers, fullest disk, internet, cluster, agent jobs. What has a row in the list when something is up has no tile | The attention list under a one-sentence headline | Fix with agent; recent work |
| Agents | None: one sentence says how many run, wait and failed | **Jobs:** each lane with what holds it and what waits, then what ended; each job once. **Threads:** recent work, timeline, stacked bars per day by source | Flow ribbons from project to machine, folded |
| Disks (Machines) | None: the total heads the bar | One stacked bar of all capacity coloured by host, then **per-host horizontal bars** with 25/50/75 gridlines, `used %`, `free`; tabs `All · Low space n`; sort | Proxmox storages, NAS |
| Machines | None: counts sit on the filters and the strip | One list of machines and Proxmox nodes, with filters; CPU, memory and fullest disk where there is no button; a node's containers folded under it | Off on purpose and recent Proxmox tasks, folded |
| A machine | CPU, memory, fullest disk | What needs you there | What runs, what lives there, charts, disks, processes, details |
| Projects | None: counts sit on the filters | One list of projects, clones joined, with CI, pull requests and loose ends | Pull requests, CI runs, last activity per machine, commits per day |
| Charts | None | One measurement of one thing over time | Every machine, last hour |
| Homelab | None: counts sit on the filters and the strip | One list of containers, with filters | Container page with checks, details and 24 h charts |
| Cluster | Nodes ready (segment meter) · Pods · Restarts 24 h · Throttled Pis | Pods that are not ready, with why and their logs | One table of nodes, updates, all pods, events |
| Skills | Total · Unique · Duplicates | Bar per ecosystem (claude / agents / codex / plugin) | Searchable rows, duplicate groups |

Empty/not-configured states keep the layout: KPI shows `—`, glyph greyed, one line
`Not configured: set PROXMOX_URL…` with a link to Settings.

## Accessibility guardrails

Colour is never the only channel: glyph + label accompany host colours; meters have text
equivalents (`aria-label="13 of 13 hosts reporting"`); charts have a visually hidden table or
summary; contrast AA for text on the dark canvas; reduced motion disables ribbon animation.

Text is sized in `rem`, so it follows the reader's own setting: 13 px for small print, 15 px for the rest, 16 px for status marks.

Touch targets: a control that sets its own `min-height` writes it as `max(<size>, var(--target))`.
`--target` is 44 px on touch screens and 0 elsewhere, so desktop keeps the component's size. The
zero-specificity floor at the end of `styles.css` only covers controls without a size of their own.

## Additions from the second reference video (https://youtu.be/FKKO0O7DjZA, ≈ 20:50, 23:00, 54:10, 1:11:30)

- **Usage page (tokens + estimated cost).** Range tabs `Today · 7d · 30d · 90d · 6m`, a `Tokens | Cost`
  toggle, 3 KPIs (tokens, est. cost, sessions) each with a delta vs the previous period (`↑ 202 %`),
  a stacked bar chart per day with a **group-by switch** `Host · Model · Project · Source`, bar/line
  toggle, the current (partial) day drawn **hatched**, and a hover tooltip listing the day's breakdown
  with values. Below it, the triad lists (Models / Projects / Hosts) with sparkline, value and share.
  Cost is an estimate from a hub-side price table (`apps/hub/src/pricing.ts`, per model per million
  tokens incl. cache read/write rates); unknown models show tokens only and are flagged.
- **Recent work gallery.** A grid of the latest agent work across machines (LLM threads, PRs, agent
  jobs): title, short subtitle, an identity line `agent@host` (e.g. `claude@mbp`, `codex@vega`) in
  monospace, and a relative age. Thumbnail = host colour field + glyph + source icon (no screenshots
  needed). Lives under Agents, Threads (a grid on wide screens); on phones it is a strip
  everywhere.
- **Segmented goal meter.** A row of discrete ticks filling toward a goal with the goal label at the
  end (`50 % goal`). Use for slots in use, nodes ready, backup coverage, disk headroom.
