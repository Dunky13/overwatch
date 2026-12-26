import type { Filter } from "./containers.ts";
import type { IconName } from "./icons.tsx";

export type Page = {
  to: string;
  label: string;
  /** Other words people search this page by. */
  words: string;
  /** The same list, showing a part of it. The first one is the page itself. */
  filters?: { id: Filter; to: string; label: string; words: string }[];
};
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
] satisfies Page["filters"];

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
      { to: "/hosts", label: "All machines", words: "hosts computers servers daemon" },
      { to: "/storage", label: "Storage", words: "disk space free full volumes" },
      { to: "/homelab#wake", label: "Wake", words: "wake on lan wol turn on device pc" },
      { to: "/homelab#nodes", label: "Proxmox nodes", words: "pve capacity tasks" },
      { to: "/metrics", label: "Charts", words: "metrics history graphs series" },
    ],
  },
  {
    label: "Code",
    icon: "git",
    pages: [
      { to: "/dev", label: "Activity", words: "dev ci pull requests issues threads agents" },
      { to: "/projects", label: "Projects", words: "git repositories uncommitted dirty unpushed" },
      { to: "/queue", label: "Agent queue", words: "jobs running waiting leases" },
      { to: "/usage", label: "AI cost", words: "ai usage tokens spend money claude codex" },
      { to: "/skills", label: "Skills", words: "plugins claude codex" },
      { to: "/traces", label: "Traces", words: "model requests sessions" },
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
  let best: { area: Area; page: Page } | null = null;
  for (const area of AREAS)
    for (const page of area.pages) {
      if (page.to === at) return { area, page };
      if (page.to.includes("#")) continue;
      if ((path === page.to || path.startsWith(`${page.to}/`)) && page.to.length > (best?.page.to.length ?? 0))
        best = { area, page };
    }
  return best;
}
