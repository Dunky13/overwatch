# Design direction (owner feedback 2026-12-14)

> "Current screenshots are too text heavy. Hard to understand and interpret."

Inspiration: the fleet dashboards shown in https://youtu.be/Wr4er9npv5c (≈ 08:30–16:20). We adopt
their **principles**, not their look: Overwatch keeps its own name, palette, and glyphs.

## Principles

1. **Numbers first, words last.** Every page opens with a row of 3–4 KPIs: a tiny label with icon,
   one **big numeral** (≈ 40 px, tabular, unit in small muted text, e.g. `13 / 13`, `421.2 GiB`),
   one short muted caption (`5 running · 29 queued`), and a mini glyph on the right that encodes the
   same value visually: a **segment meter** (one tick per host/worker, lit = healthy) or a **ring
   gauge** (fraction used/free). The glyph must be readable without reading the number.
2. **One hero visual per page**, chosen for the question the page answers: bar chart of activity
   over time, horizontal capacity bars, or a flow diagram. Not a grid of identical cards.
3. **Attention is a compact list, not cards.** One line per item: small category icon, short
   sentence (`vega / · 12 GiB free`), chevron. Count in the header corner. Severity by icon colour,
   no badge pills. It sits beside the hero visual on desktop, under it on mobile.
4. **Entity identity.** Every host (and forge, integration) gets a stable colour + glyph
   (deterministic from its name, user-overridable later). The same colour is used in every chart,
   bar, ribbon and list, so you recognise `vega` everywhere without reading.
5. **Rows over cards for collections.** Services/integrations as table rows: name (+ external
   link), status dot + word (`Ready`), one key number with unit, one secondary link, age (`24s ago`),
   chevron. Projects, hosts, threads the same.
6. **Inline progress rows** for anything partial: `Cluster  ▬▬▬▬▬▬░░░  7 / 9 nodes ready ›`.
7. **Calm canvas.** Near-black background (light theme equivalent), generous whitespace, centred
   content column (max ≈ 1040 px), top navigation on desktop (bottom tab bar on mobile), page
   header with title + `● Live`, clock, refresh, theme toggle. Monospace only for small metadata
   captions and numbers in tables. Gridlines faint (25/50/75 %).
8. **Text is secondary detail.** Explanations, paths and raw values go into the drill-down page or
   a `title`/hover, never into the overview.

## Page mapping

| Page | KPIs | Hero visual | Secondary |
|---|---|---|---|
| Overview | Hosts reporting (segment meter) · Agent jobs running/queued (segment meter) · Worst disk free (ring) · Dirty projects / total (ring) | CPU (or net) across hosts, last hour, bar chart, host-coloured; toggle metric | Needs attention list; inline rows for Cluster, Proxmox guests, CI; Services rows (Proxmox, OPNsense, Forges, k3s, Tailscale, T3 Code, Agent queue) |
| Agent queue | Running · Queued · Failed 24 h · Hosts busy (Running, Queued and Hosts busy count command jobs only, not leases; lane headers show slot use) | **Flow ribbons: project queues (left) → hosts (right)**, ribbons coloured by host, line style = state (running/waiting) | Host list with `2 / 2 busy`, peak memory |
| Storage | Used of total + free | One stacked bar of all capacity coloured by host, then **per-host horizontal bars** with 25/50/75 gridlines, `used %`, `free`; tabs `All · Low space n`; sort | Proxmox storages, NAS |
| Hosts | Online · Avg CPU · Avg mem · Throttled | Small multiples: one sparkline tile per host in its colour | Host rows; detail page = KPIs + CPU/mem/net charts + disks bars + generic sections tree |
| Projects | Dirty · Unpushed · No remote · Stale · Untracked | Activity strip: last-commit recency per project as a dot timeline (x = days ago), coloured by host | Project rows with branch, ahead/behind glyph (↑3 ↓1), modified count chip |
| Dev / Threads | Threads 24 h (in N projects) · Failing CI · Queued CI (oldest) · Open PRs | Stacked bars per day by source (T3 / Claude / Codex); range tabs Today · 7d · 30d · 90d | Triad lists **Projects / Hosts / Sources** each row: name, mini sparkline, count, share % |
| Homelab | Guests running · WAN latency · DHCP leases · Tailscale online | Proxmox node capacity bars + gateway latency chart | Guest rows with power actions |
| Cluster | Nodes ready (segment meter) · Pods · Restarts 24 h · Throttled Pis | Node tiles in a rack-like grid (CPU/mem/temp meters per Pi) | Not-ready workloads, events |
| Skills | Total · Unique · Duplicates | Bar per ecosystem (claude / agents / codex / plugin) | Searchable rows, duplicate groups |

Empty/not-configured states keep the layout: KPI shows `—`, glyph greyed, one line
`Not configured: set PROXMOX_URL…` with a link to Settings.

## Accessibility guardrails

Colour is never the only channel: glyph + label accompany host colours; meters have text
equivalents (`aria-label="13 of 13 hosts reporting"`); charts have a visually hidden table or
summary; contrast AA for text on the dark canvas; reduced motion disables ribbon animation.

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
  needed). Lives on Dev (a grid on wide screens) and as a strip on Overview; on phones it is a strip
  everywhere.
- **Segmented goal meter.** A row of discrete ticks filling toward a goal with the goal label at the
  end (`50 % goal`). Use for slots in use, nodes ready, backup coverage, disk headroom.
