import { useEffect, useId, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { Icon, type IconName } from "./icons.tsx";
import { useOpnsenseData, useProxmoxData } from "./integrations.ts";
import { AREAS } from "./nav.ts";
import { projectHref } from "./links.tsx";
import { useHomelab, useHosts, useProjects } from "./queries.ts";
import { safeHref } from "./url.ts";

export type Hit = { key: string; label: string; sub: string; words?: string; icon: IconName } & (
  | { to: string }
  | { href: string }
);

const DO: Hit[] = [
  {
    key: "do-new",
    label: "New container",
    sub: "Do",
    words: "create lxc install app",
    icon: "bolt",
    to: "/homelab/new",
  },
  { key: "do-upd", label: "Update containers", sub: "Do", words: "packages", icon: "bolt", to: "/homelab#updates" },
  { key: "do-wake", label: "Wake a device", sub: "Do", words: "wol turn on", icon: "bolt", to: "/homelab#wake" },
  { key: "do-print", label: "Print a file", sub: "Do", words: "document pdf", icon: "bolt", to: "/print" },
  { key: "do-scan", label: "Scan a page", sub: "Do", words: "document", icon: "bolt", to: "/scan" },
];
const PAGES: Hit[] = AREAS.flatMap((a) =>
  a.pages.flatMap((p) => [
    {
      key: p.to,
      label: p.label,
      sub: a.label === p.label ? "Page" : `Page in ${a.label}`,
      words: p.words,
      icon: a.icon,
      to: p.to,
    },
    ...(p.filters ?? [])
      .filter((f) => f.to !== p.to)
      .map((f) => ({ key: f.to, label: f.label, sub: `In ${p.label}`, words: f.words, icon: a.icon, to: f.to })),
  ]),
);

/** Every word must occur; a hit on the start of the name comes first, then on the name, then on anything else. */
export function match(hits: Hit[], query: string): Hit[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return hits;
  const rank = (h: Hit) => {
    const label = h.label.toLowerCase();
    return label.startsWith(words[0] ?? "") ? 0 : words.every((w) => label.includes(w)) ? 1 : 2;
  };
  return hits
    .filter((h) => {
      const text = `${h.label} ${h.sub} ${h.words ?? ""}`.toLowerCase();
      return words.every((w) => text.includes(w));
    })
    .map((h, i) => ({ h, i, r: rank(h) }))
    .toSorted((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.h);
}

function useHits(): Hit[] {
  const pve = useProxmoxData();
  const opn = useOpnsenseData();
  const hosts = useHosts();
  const projects = useProjects();
  const lab = useHomelab();
  return [
    ...DO,
    ...(pve.data?.guests ?? [])
      .filter((g) => !g.template)
      .map((g) => ({
        key: `g${g.vmid}`,
        label: g.name,
        sub: `${g.type === "lxc" ? "Container" : "VM"} ${g.vmid} on ${g.node}`,
        words: g.config?.ip ?? "",
        icon: "chip" as const,
        to: `/homelab/guests/${g.vmid}`,
      })),
    ...(hosts.data?.hosts ?? []).map((h) => ({
      key: `h${h.id}`,
      label: h.name,
      sub: "Machine",
      words: h.info?.model ?? "",
      icon: "host" as const,
      to: `/hosts/${h.id}`,
    })),
    ...(lab.data?.devices ?? []).map((d) => ({
      key: `w${d.id}`,
      label: `Wake ${d.name}`,
      sub: "Wake-on-LAN",
      icon: "bolt" as const,
      to: "/homelab#wake",
    })),
    ...PAGES,
    ...(opn.data?.caddy.sites ?? []).flatMap((s) => {
      const href = safeHref(`https://${s.fqdn}`);
      return href ? [{ key: `s${s.fqdn}`, label: s.fqdn, sub: "Opens the site", icon: "globe" as const, href }] : [];
    }),
    ...(projects.data?.projects ?? []).map((p) => ({
      key: `p${p.hostId}${p.path}`,
      label: p.name,
      sub: `Project on ${p.hostName}`,
      words: p.path,
      icon: "folder" as const,
      to: projectHref(p),
    })),
  ];
}

const SHOWN = 30;

function Results({ close }: { close: () => void }) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const navigate = useNavigate();
  const listId = useId();
  const list = useRef<HTMLUListElement>(null);
  const hits = match(useHits(), query).slice(0, SHOWN);
  // Before anything is typed the list is a menu of what you can do and where you can go.
  const shown = query.trim() ? hits : [...DO, ...PAGES];
  const at = Math.min(active, shown.length - 1);
  useEffect(() => {
    list.current?.children[at]?.scrollIntoView({ block: "nearest" });
  }, [at]);
  const open = (h: Hit | undefined) => {
    if (!h) return;
    close();
    if ("href" in h) window.open(h.href, "_blank", "noopener,noreferrer");
    else void navigate(h.to);
  };
  return (
    <>
      <div className="search-head">
        <Icon name="search" size={16} />
        <input
          type="search"
          role="combobox"
          aria-label="Search containers, machines, projects and pages"
          aria-expanded="true"
          aria-controls={listId}
          aria-activedescendant={shown[at] ? `${listId}-${at}` : undefined}
          aria-autocomplete="list"
          placeholder="Container, machine, project or page"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          enterKeyHint="go"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
            if (step && shown.length > 0) {
              e.preventDefault();
              setActive((at + step + shown.length) % shown.length);
            } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              open(shown[at]);
            }
          }}
        />
        <button type="button" className="btn btn-quiet" onClick={close}>
          Close
        </button>
      </div>
      <ul ref={list} id={listId} role="listbox" aria-label="Results" className="search-list">
        {shown.map((h, i) => (
          <li
            key={h.key}
            id={`${listId}-${i}`}
            role="option"
            aria-selected={i === at}
            onPointerMove={() => setActive(i)}
            onClick={() => open(h)}
          >
            <Icon name={h.icon} size={15} />
            <span className="search-label">{h.label}</span>
            <span className="muted small">{h.sub}</span>
          </li>
        ))}
      </ul>
      <p className={shown.length === 0 ? "search-none muted" : "sr-only"} role="status">
        {shown.length === 0 ? `Nothing found for "${query}"` : query ? `${shown.length} results` : ""}
      </p>
    </>
  );
}

/** Jump to anything. Opens from the header button, Ctrl or Cmd + K, and "/" outside a field. */
export function Search({ open, setOpen }: { open: boolean; setOpen: (open: boolean) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (open) dialog.current?.showModal();
    else dialog.current?.close();
  }, [open]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLElement && e.target.closest("input, textarea, select, [contenteditable]");
      const wanted = (e.key.toLowerCase() === "k" && (e.metaKey || e.ctrlKey)) || (e.key === "/" && !typing);
      if (!wanted) return;
      e.preventDefault();
      setOpen(true);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [setOpen]);
  return (
    <dialog
      ref={dialog}
      className="search"
      aria-label="Search"
      onClose={() => setOpen(false)}
      onClick={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      {open ? <Results close={() => setOpen(false)} /> : null}
    </dialog>
  );
}
