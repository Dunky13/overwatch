import type { IconName } from "./icons.tsx";

export type Page = {
  to: string;
  label: string;
  /** Other words people search this page by. */
  words: string;
  /** The same things, showing a part or another side of them. The first one is the page itself. */
  filters?: readonly PageFilter[];
};
export type PageFilter = { id: string; to: string; label: string; words: string };
export type Area = { label: string; icon: IconName; pages: [Page, ...Page[]] };

// A container is in one list. What were pages of their own (Updates, Backups, Alignment) are filters of it.
export const CONTAINER_FILTERS = [
  { id: "all", to: "/homelab", label: "All", words: "" },
  { id: "needs", to: "/homelab#needs", label: "Needs you", words: "containers problems attention" },
  { id: "updates", to: "/homelab#updates", label: "Updates", words: "containers packages upgrade apt" },
  { id: "backups", to: "/homelab#backups", label: "Backup trouble", words: "containers backups vzdump restore jobs" },
  {
    id: "alignment",
    to: "/homelab#alignment",
    label: "Address trouble",
    words: "containers alignment routes caddy reservations dhcp kea mac hostnames mismatch",
  },
] as const satisfies readonly PageFilter[];

// So is a machine. Its disks and what else is on the network were pages of their own, and keep those addresses.
export const MACHINE_FILTERS = [
  { id: "all", to: "/hosts", label: "All", words: "" },
  { id: "needs", to: "/hosts#needs", label: "Needs you", words: "machines problems attention" },
  { id: "disks", to: "/storage", label: "Disks", words: "storage disk space free full volumes" },
  {
    id: "devices",
    to: "/homelab#wake",
    label: "Other devices",
    words: "wake on lan wol turn on device pc not monitored install daemon",
  },
] as const satisfies readonly PageFilter[];

export const PROJECT_FILTERS = [
  { id: "all", to: "/projects", label: "All", words: "" },
  {
    id: "needs",
    to: "/projects?filter=needs",
    label: "Needs you",
    words: "projects failing ci uncommitted attention problems",
  },
  { id: "dirty", to: "/projects?filter=dirty", label: "Uncommitted", words: "projects dirty changes" },
  { id: "unpushed", to: "/projects?filter=unpushed", label: "Not pushed", words: "projects branches unpushed" },
  { id: "no-remote", to: "/projects?filter=no-remote", label: "No remote", words: "projects without remote" },
  { id: "stale", to: "/projects?filter=stale", label: "Stale", words: "projects old untouched" },
  { id: "plain", to: "/projects?filter=plain", label: "Not in git", words: "projects folders" },
] as const satisfies readonly PageFilter[];

export const AGENT_FILTERS = [
  { id: "jobs", to: "/queue", label: "Jobs", words: "agent queue running waiting leases" },
  { id: "threads", to: "/dev", label: "Threads", words: "activity recent work timeline" },
] as const satisfies readonly PageFilter[];

export const AI_FILTERS = [
  { id: "cost", to: "/usage", label: "Cost and tokens", words: "ai usage spend money claude codex" },
  { id: "requests", to: "/traces", label: "Every request", words: "traces model requests sessions tools" },
] as const satisfies readonly PageFilter[];

// The one map of the app: top bar, phone tab bar, section strip and search all read it.
// Homelab's sections keep their #hash addresses, which alerts and bookmarks already point at.
export const AREAS: Area[] = [
  { label: "Home", icon: "home", pages: [{ to: "/", label: "Home", words: "overview attention problems" }] },
  {
    label: "Homelab",
    icon: "chip",
    pages: [
      {
        to: "/homelab",
        label: "Containers",
        words: "guests lxc vm proxmox apps updates backups alignment",
        filters: CONTAINER_FILTERS,
      },
      { to: "/homelab#security", label: "Security", words: "notices exposed access list caddy" },
      { to: "/homelab#network", label: "Network", words: "opnsense firewall dhcp leases gateway sites" },
      { to: "/homelab#tailscale", label: "Tailscale", words: "vpn tailnet devices" },
      { to: "/cluster", label: "Cluster", words: "k3s kubernetes raspberry pi pods nodes package updates" },
    ],
  },
  {
    label: "Machines",
    icon: "host",
    pages: [
      {
        to: "/hosts",
        label: "Machines",
        words: "hosts computers servers proxmox nodes daemon",
        filters: MACHINE_FILTERS,
      },
      { to: "/metrics", label: "Charts", words: "metrics history graphs series" },
    ],
  },
  {
    label: "Code",
    icon: "git",
    pages: [
      {
        to: "/projects",
        label: "Projects",
        words: "git repositories ci pull requests issues",
        filters: PROJECT_FILTERS,
      },
      { to: "/queue", label: "Agents", words: "claude codex t3 code", filters: AGENT_FILTERS },
      { to: "/usage", label: "AI use", words: "ai cost tokens", filters: AI_FILTERS },
      { to: "/skills", label: "Skills", words: "plugins claude codex" },
    ],
  },
  {
    label: "Tools",
    icon: "tools",
    pages: [
      { to: "/print", label: "Print", words: "printer paper document pdf 3d prusa" },
      { to: "/scan", label: "Scan", words: "scanner document" },
      { to: "/actions", label: "Actions", words: "run plans audit log history changes" },
      { to: "/settings", label: "Settings", words: "integrations alerts theme dark light add host enrol" },
    ],
  },
];

/** The area and page an address belongs to: an exact #section first, then the longest matching path. */
export function locate(address: string): { area: Area; page: Page } | null {
  const path = address.replace(/[?#].*$/, "");
  const at = path + (/#.*$/.exec(address)?.[0] ?? "");
  let best: { area: Area; page: Page; length: number } | null = null;
  for (const area of AREAS)
    for (const page of area.pages)
      for (const { to } of [page, ...(page.filters ?? [])]) {
        if (to === at) return { area, page };
        if (/[?#]/.test(to)) continue;
        if ((path === to || path.startsWith(`${to}/`)) && to.length > (best?.length ?? 0))
          best = { area, page, length: to.length };
      }
  return best && { area: best.area, page: best.page };
}
