import { NavLink, Outlet, Route, Routes, useLocation } from "react-router";
import { useEffect, useRef, useState } from "react";
import { useDismissable } from "./dismiss.ts";
import { useIsFetching, useQueryClient } from "@tanstack/react-query";
import { Icon } from "./icons.tsx";
import { ApiFailure } from "./api.ts";
import { useLiveEvents, type Live } from "./events.ts";
import { useMe } from "./queries.ts";
import { useTheme } from "./theme.ts";
import { ErrorState, Loading } from "./ui.tsx";
import { ActionsPage } from "./pages/Actions.tsx";
import { ClusterPage } from "./pages/Cluster.tsx";
import { DevPage } from "./pages/Dev.tsx";
import { HomelabPage } from "./pages/Homelab.tsx";
import { HostDetailPage, HostsPage } from "./pages/Hosts.tsx";
import { MetricsPage } from "./pages/Metrics.tsx";
import { MorePage } from "./pages/More.tsx";
import { OverviewPage } from "./pages/Overview.tsx";
import { UsagePage } from "./pages/Usage.tsx";
import { TracesPage } from "./pages/Traces.tsx";
import { QueuePage } from "./pages/Queue.tsx";
import { StoragePage } from "./pages/Storage.tsx";
import { PrintPage } from "./pages/Print.tsx";
import { ScanPage } from "./pages/Scan.tsx";
import { ProjectsPage } from "./pages/Projects.tsx";
import { SettingsPage } from "./pages/Settings.tsx";
import { SkillsPage } from "./pages/Skills.tsx";

export const NAV = [
  { to: "/", label: "Overview", end: true, tab: true },
  { to: "/hosts", label: "Hosts", tab: true },
  { to: "/projects", label: "Projects", tab: true },
  { to: "/queue", label: "Queue" },
  { to: "/storage", label: "Storage" },
  { to: "/homelab", label: "Homelab", tab: true },
  { to: "/dev", label: "Dev" },
  { to: "/usage", label: "Usage" },
  { to: "/cluster", label: "Cluster", more: true },
  { to: "/skills", label: "Skills", more: true },
  { to: "/traces", label: "Traces", more: true },
  { to: "/metrics", label: "Metrics", more: true },
  { to: "/actions", label: "Actions", more: true },
  { to: "/print", label: "Print", more: true },
  { to: "/scan", label: "Scan", more: true },
  { to: "/settings", label: "Settings", more: true },
] as const;

function SignIn() {
  return (
    <main className="signin">
      <h1>Overwatch</h1>
      <p className="muted">Sign in to see what is going on, where.</p>
      <a className="btn btn-primary" href="/api/login">
        Sign in
      </a>
    </main>
  );
}

const LIVE_LABEL: Record<Live, string> = { connecting: "Connecting", live: "Live", offline: "Offline" };

function Clock() {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 15_000);
    return () => clearInterval(t);
  }, []);
  return (
    <time className="clock mono" dateTime={now.toISOString()}>
      {now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
    </time>
  );
}

const MORE_PATHS: string[] = NAV.filter((n) => !("tab" in n)).map((n) => n.to);

function Shell() {
  const [theme, cycleTheme] = useTheme();
  const live = useLiveEvents(true);
  const qc = useQueryClient();
  const { pathname } = useLocation();
  const main = useRef<HTMLElement>(null);
  const isFetching = useIsFetching();
  const moreMenu = useDismissable(pathname);
  // Move focus to the page on route change so keyboard and screen reader users land in the content.
  useEffect(() => {
    main.current?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [pathname]);
  const tools = (
    <div className="tools">
      <span className={`live live-${live}`} role="status">
        <span className="live-dot" aria-hidden="true" />
        {LIVE_LABEL[live]}
      </span>
      <Clock />
      <button
        type="button"
        className={`icon-btn${isFetching ? " spinning" : ""}`}
        onClick={() => void qc.invalidateQueries()}
        aria-label="Refresh data"
      >
        <Icon name="refresh" size={15} />
      </button>
      <button
        type="button"
        className="icon-btn"
        onClick={cycleTheme}
        aria-label={`Theme: ${theme}. Switch theme`}
        title={`Theme: ${theme}`}
      >
        <Icon name="sun" size={15} />
        <span className="icon-btn-text">{theme === "system" ? "Auto" : theme === "light" ? "Light" : "Dark"}</span>
      </button>
    </div>
  );
  const primary = NAV.filter((n) => !("more" in n));
  const more = NAV.filter((n) => "more" in n);
  return (
    <div className="shell">
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <div className="topbar-in">
          <span className="brand">
            <span className="brand-mark" aria-hidden="true" />
            Overwatch
          </span>
          <nav className="topnav" aria-label="Main">
            <ul>
              {primary.map((n) => (
                <li key={n.to}>
                  <NavLink to={n.to} end={"end" in n ? n.end : false}>
                    {n.label}
                  </NavLink>
                </li>
              ))}
              <li>
                <details className="more-menu" ref={moreMenu}>
                  <summary className={more.some((m) => m.to === pathname) ? "active" : ""}>More</summary>
                  <ul>
                    {more.map((n) => (
                      <li key={n.to}>
                        <NavLink
                          to={n.to}
                          onClick={() => {
                            if (moreMenu.current) moreMenu.current.open = false;
                          }}
                        >
                          {n.label}
                        </NavLink>
                      </li>
                    ))}
                  </ul>
                </details>
              </li>
            </ul>
          </nav>
          {tools}
        </div>
      </header>
      <main id="main" ref={main} tabIndex={-1}>
        {import.meta.env.VITE_DEMO === "1" ? (
          <p className="banner banner-info small" role="note">
            Demo with mock data. Changes are disabled.
          </p>
        ) : null}
        <Outlet />
      </main>
      <nav className="tabbar" aria-label="Primary">
        {NAV.filter((n) => "tab" in n).map((n) => (
          <NavLink key={n.to} to={n.to} end={"end" in n ? n.end : false}>
            {n.label}
          </NavLink>
        ))}
        <NavLink to="/more" className={({ isActive }) => (isActive || MORE_PATHS.includes(pathname) ? "active" : "")}>
          More
        </NavLink>
      </nav>
    </div>
  );
}

export function App() {
  const me = useMe();
  if (me.isPending) return <Loading label="Connecting to the hub" />;
  if (me.error instanceof ApiFailure && me.error.status === 401) return <SignIn />;
  if (me.isError) return <ErrorState error={me.error} onRetry={() => void me.refetch()} />;
  return (
    <Routes>
      <Route element={<Shell />}>
        <Route index element={<OverviewPage />} />
        <Route path="hosts" element={<HostsPage />} />
        <Route path="hosts/:id" element={<HostDetailPage />} />
        <Route path="projects" element={<ProjectsPage />} />
        <Route path="usage" element={<UsagePage />} />
        <Route path="traces" element={<TracesPage />} />
        <Route path="queue" element={<QueuePage />} />
        <Route path="storage" element={<StoragePage />} />
        <Route path="homelab" element={<HomelabPage />} />
        <Route path="cluster" element={<ClusterPage />} />
        <Route path="dev" element={<DevPage />} />
        <Route path="skills" element={<SkillsPage />} />
        <Route path="metrics" element={<MetricsPage />} />
        <Route path="actions" element={<ActionsPage />} />
        <Route path="print" element={<PrintPage />} />
        <Route path="scan" element={<ScanPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="more" element={<MorePage />} />
        <Route
          path="*"
          element={
            <main id="main" className="notfound">
              <h1>Not found</h1>
              <p className="muted">No such page.</p>
            </main>
          }
        />
      </Route>
    </Routes>
  );
}
