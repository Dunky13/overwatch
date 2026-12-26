import { Link, Navigate, Outlet, Route, Routes, useLocation, useSearchParams } from "react-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { Icon } from "./icons.tsx";
import { ApiFailure } from "./api.ts";
import { useNeedsCount } from "./containers.ts";
import { useMachineCount } from "./machines.ts";
import { useProjectList } from "./projects.ts";
import { useLiveEvents, type Live } from "./events.ts";
import { AREAS, locate } from "./nav.ts";
import { useHomelab, useMe } from "./queries.ts";
import { Search } from "./search.tsx";
import { ErrorState, Loading } from "./ui.tsx";
import { ActionsPage } from "./pages/Actions.tsx";
import { ClusterPage } from "./pages/Cluster.tsx";
import { DevPage } from "./pages/Dev.tsx";
import { HomelabPage } from "./pages/Homelab.tsx";
import { GuestPage } from "./pages/HomelabGuest.tsx";
import { HostDetailPage, HostsPage } from "./pages/Hosts.tsx";
import { MetricsPage } from "./pages/Metrics.tsx";
import { NewContainerPage } from "./pages/NewContainer.tsx";
import { OverviewPage } from "./pages/Overview.tsx";
import { UsagePage } from "./pages/Usage.tsx";
import { TracesPage } from "./pages/Traces.tsx";
import { QueuePage } from "./pages/Queue.tsx";
import { PrintPage } from "./pages/Print.tsx";
import { ScanPage } from "./pages/Scan.tsx";
import { ProjectPage } from "./pages/Project.tsx";
import { ProjectsPage } from "./pages/Projects.tsx";
import { SettingsPage } from "./pages/Settings.tsx";
import { SkillsPage } from "./pages/Skills.tsx";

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

const FromState = z.object({ from: z.string() });
const PartState = z.object({ part: z.literal(true) });

const Count = ({ n }: { n: number | undefined }) => (n ? <span className="subnav-count"> {n}</span> : null);
// Read only where it shows: it needs every project, which the other areas do not load.
const ProjectCount = () => {
  const { all, counts } = useProjectList();
  return <Count n={counts(all)?.needs} />;
};

function Shell() {
  const live = useLiveEvents(true);
  const { pathname, search, hash, state } = useLocation();
  const plan = new URLSearchParams(search).get("plan");
  // Projects and the page of one project share a path. The filters of the list must not move focus.
  const project = new URLSearchParams(search).has("path") ? search : null;
  const main = useRef<HTMLElement>(null);
  const strip = useRef<HTMLElement>(null);
  const [searching, setSearching] = useState(false);
  const lab = useHomelab();
  // A plan is a step in what you were doing, so its page keeps the place it was opened from.
  const from = FromState.safeParse(state).data?.from;
  const here = locate(pathname === "/actions" && from ? from : `${pathname}${hash}`);
  const page = here?.page.to;
  const label = here?.page.label;
  // Move focus to the page on route change so keyboard and screen reader users land in the content.
  // A layout effect: it runs before the page's own effects, which may scroll to what a link points at.
  useLayoutEffect(() => {
    // Another part of the same page can be another component: focus stays on the filter that was chosen.
    const part = PartState.safeParse(state).success
      ? main.current?.querySelector<HTMLElement>(".ct-filters [aria-current]")
      : null;
    (part ?? main.current)?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }, [pathname, page, plan, project]);
  // Before the page's own header names the thing it shows, in an effect that runs later.
  useLayoutEffect(() => {
    document.title = label && page !== "/" ? `${label} · Overwatch` : "Overwatch";
  }, [pathname, page, label]);
  useEffect(() => {
    // On phones the strip scrolls sideways: keep the current section in view.
    const current = strip.current?.querySelector<HTMLElement>("[aria-current]");
    if (strip.current && current)
      strip.current.scrollLeft = current.offsetLeft - (strip.current.clientWidth - current.offsetWidth) / 2;
  }, [page, label]);
  const counts: Record<string, number | undefined> = {
    "/homelab": useNeedsCount(),
    "/hosts": useMachineCount(),
    "/homelab#security": lab.data?.findings.filter((f) => !f.acknowledged).length,
  };
  const areas = AREAS.map((a) => (
    <Link
      key={a.label}
      to={a.pages[0].to}
      className={a === here?.area ? "active" : undefined}
      aria-current={a === here?.area ? (a.pages[0] === here.page ? "page" : "true") : undefined}
    >
      <Icon name={a.icon} size={18} />
      {a.label}
    </Link>
  ));
  return (
    <div className="shell">
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <div className="topbar-in">
          <Link to="/" className="brand" aria-label="Overwatch, home">
            <span className="brand-mark" aria-hidden="true" />
            Overwatch
          </Link>
          <nav className="topnav" aria-label="Main">
            {areas}
          </nav>
          <div className="tools">
            <span className={`live live-${live}`} role="status">
              <span className="live-dot" aria-hidden="true" />
              {LIVE_LABEL[live]}
            </span>
            <button type="button" className="search-btn" onClick={() => setSearching(true)} aria-keyshortcuts="Meta+K">
              <Icon name="search" size={16} />
              Search <kbd aria-hidden="true">⌘K</kbd>
            </button>
          </div>
        </div>
      </header>
      {here && here.area.pages.length > 1 ? (
        <nav className="subnav" aria-label={here.area.label} ref={strip}>
          <ul>
            {here.area.pages.map((p) => (
              <li key={p.to}>
                <Link to={p.to} aria-current={p === here.page ? "page" : undefined}>
                  {p.label}
                  {p.to === "/projects" ? <ProjectCount /> : <Count n={counts[p.to]} />}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
      ) : null}
      <main id="main" ref={main} tabIndex={-1}>
        {import.meta.env.VITE_DEMO === "1" ? (
          <p className="banner banner-info small" role="note">
            Demo with made-up data. Try the buttons: they show what would happen, and nothing is changed.
          </p>
        ) : null}
        <Outlet />
      </main>
      <nav className="tabbar" aria-label="Main, bottom">
        {areas}
      </nav>
      <Search open={searching} setOpen={setSearching} />
    </div>
  );
}

// Alerts, search and Home have always pointed at a project with `?host=&path=`.
function Projects() {
  const [params] = useSearchParams();
  const path = params.get("path");
  return path ? <ProjectPage host={params.get("host")} path={path} /> : <ProjectsPage />;
}

// Alerts sent before Projects showed CI point at a repository here.
function Dev() {
  const { search } = useLocation();
  return new URLSearchParams(search).has("repo") ? <Navigate to={`/projects${search}`} replace /> : <DevPage />;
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
        <Route path="projects" element={<Projects />} />
        <Route path="usage" element={<UsagePage />} />
        <Route path="traces" element={<TracesPage />} />
        <Route path="queue" element={<QueuePage />} />
        <Route path="storage" element={<HostsPage filter="disks" />} />
        <Route path="homelab" element={<HomelabPage />} />
        <Route path="homelab/new" element={<NewContainerPage />} />
        <Route path="homelab/guests/:vmid" element={<GuestPage />} />
        <Route path="cluster" element={<ClusterPage />} />
        <Route path="dev" element={<Dev />} />
        <Route path="skills" element={<SkillsPage />} />
        <Route path="metrics" element={<MetricsPage />} />
        <Route path="actions" element={<ActionsPage />} />
        <Route path="print" element={<PrintPage />} />
        <Route path="scan" element={<ScanPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="more" element={<Navigate to="/" replace />} />
        <Route
          path="*"
          element={
            <div className="notfound">
              <h1>Not found</h1>
              <p className="muted">
                No such page. Go to <Link to="/">Home</Link>, or use Search.
              </p>
            </div>
          }
        />
      </Route>
    </Routes>
  );
}
