import { useState, type FormEvent } from "react";
import { flushSync } from "react-dom";
import { Link, useNavigate } from "react-router";
import type { LaneView } from "@overwatch/protocol";
import { errorMessage } from "../api.ts";
import { useCatalog, useCreatePlan, useHomelab } from "../queries.ts";
import { Async, PageHeader } from "../ui.tsx";

const EXPOSURE = [
  ["gated", "Only at home and over VPN", "Gets a hostname in Caddy, behind the access list."],
  [
    "open",
    "Everyone on the internet",
    "Gets a hostname in Caddy without an access list. Its own login is the only lock.",
  ],
  ["none", "Not published", "No hostname. Reach it on its IP address."],
] as const;
type Exposure = (typeof EXPOSURE)[number][0];

const HOSTNAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export function ContainerForm({ lanes }: { lanes: LaneView[] }) {
  const catalog = useCatalog(true);
  const create = useCreatePlan();
  const navigate = useNavigate();
  const [node, setNode] = useState(lanes.find((l) => !l.unavailable)?.node ?? "");
  const [app, setApp] = useState("");
  const [host, setHost] = useState<string | null>(null);
  const [exposure, setExposure] = useState<Exposure>("gated");
  const [port, setPort] = useState("");
  const [errors, setErrors] = useState<{ app?: string; host?: string; port?: string }>({});
  const lane = lanes.find((l) => l.node === node);
  const slug = app.trim().toLowerCase();
  const meta = catalog.data?.apps.find((a) => a.slug === slug);
  const hostname = host ?? slug;
  const published = exposure !== "none";

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!lane) return;
    const n = Number(port);
    const next = {
      ...(lane.apps.includes(slug)
        ? {}
        : { app: slug ? `${slug} is not in the script mirror on ${lane.node}` : "Choose an app" }),
      ...(HOSTNAME.test(hostname) ? {} : { host: "Use lowercase letters, digits and dashes" }),
      ...(published && port === "" && !meta?.port ? { port: "This app has no known port: fill it in" } : {}),
      ...(published && port !== "" && !(Number.isInteger(n) && n >= 1 && n <= 65535)
        ? { port: "A number from 1 to 65535" }
        : {}),
    };
    // Shown before the focus moves, so a screen reader reads the field with its error.
    flushSync(() => setErrors(next));
    const [wrong] = Object.keys(next);
    if (wrong) return document.getElementById(`new-${wrong}`)?.focus();
    create.mutate(
      {
        actionId: "community-scripts.launch",
        input: { node, app: slug, hostname, exposure, ...(published && port !== "" ? { port: n } : {}) },
      },
      { onSuccess: (p) => void navigate(`/actions?plan=${p.id}`, { state: { from: "/homelab/new" } }) },
    );
  };

  return (
    <form className="form new-container" onSubmit={submit} onInput={() => setErrors({})} noValidate>
      <fieldset>
        <legend>Proxmox server</legend>
        <div className="choices">
          {lanes.map((l) => (
            <label key={l.node} className="choice">
              <input
                type="radio"
                name="node"
                value={l.node}
                checked={node === l.node}
                disabled={l.unavailable !== null}
                onChange={() => setNode(l.node)}
              />
              <span className="row-main">
                <strong>{l.node}</strong>
                <span className="muted small">
                  VLAN {l.vlan} on {l.bridge}, {l.subnet}
                </span>
                {l.unavailable ? <span className="small choice-reason">{l.unavailable}</span> : null}
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {lane?.next ? (
        <dl className="facts" aria-label="What the container gets">
          <div>
            <dt>Container ID</dt>
            <dd className="mono">{lane.next.ctid}</dd>
          </div>
          <div>
            <dt>IP address</dt>
            <dd className="mono">{lane.next.ip}</dd>
          </div>
          <div>
            <dt>MAC address</dt>
            <dd className="mono">{lane.next.mac}</dd>
          </div>
          <div>
            <dt>VLAN</dt>
            <dd className="mono">{lane.vlan}</dd>
          </div>
        </dl>
      ) : null}
      {lane?.next?.reclaims ? (
        <p className="muted small">
          This address still has a DHCP reservation for {lane.next.reclaims}, whose container is gone. It is replaced.
        </p>
      ) : null}
      <div className="field">
        <label htmlFor="new-app">App</label>
        <input
          id="new-app"
          value={app}
          list="lane-apps"
          placeholder="Search community scripts"
          onChange={(e) => setApp(e.target.value)}
          aria-invalid={Boolean(errors.app)}
          aria-describedby="new-app-note"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
        />
        <span id="new-app-note" className={errors.app ? "field-error" : "muted small"}>
          {errors.app ??
            meta?.description ??
            `${lane?.apps.length ?? 0} apps in the script mirror on ${node || "the server"}`}
        </span>
      </div>
      <datalist id="lane-apps">
        {lane?.apps.map((a) => (
          <option key={a} value={a}>
            {catalog.data?.apps.find((c) => c.slug === a)?.name ?? a}
          </option>
        ))}
      </datalist>
      <div className="field">
        <label htmlFor="new-host">Hostname</label>
        <input
          id="new-host"
          value={hostname}
          onChange={(e) => setHost(e.target.value)}
          aria-invalid={Boolean(errors.host)}
          aria-describedby={errors.host ? "new-host-err" : undefined}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
        />
        {errors.host ? (
          <span id="new-host-err" className="field-error">
            {errors.host}
          </span>
        ) : null}
      </div>
      <fieldset>
        <legend>Who can open it</legend>
        <div className="choices">
          {EXPOSURE.map(([value, title, detail]) => (
            <label key={value} className="choice">
              <input
                type="radio"
                name="exposure"
                value={value}
                checked={exposure === value}
                onChange={() => setExposure(value)}
              />
              <span className="row-main">
                <strong>{title}</strong>
                <span className="muted small">{detail}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      {published ? (
        <div className="field">
          <label htmlFor="new-port">Port the app listens on</label>
          <input
            id="new-port"
            value={port}
            inputMode="numeric"
            placeholder={meta?.port ? `${meta.port} (default)` : undefined}
            onChange={(e) => setPort(e.target.value.trim())}
            aria-invalid={Boolean(errors.port)}
            aria-describedby="new-port-note"
            autoComplete="off"
          />
          <span id="new-port-note" className={errors.port ? "field-error" : "muted small"}>
            {errors.port ??
              (meta?.port
                ? "Leave empty to use the app's usual port"
                : app
                  ? `Overwatch does not know the port of ${app}: look it up in its documentation`
                  : "")}
          </span>
        </div>
      ) : null}
      {create.isError ? (
        <p className="banner banner-bad" role="alert">
          {errorMessage(create.error)}
        </p>
      ) : null}
      <div>
        <button type="submit" className="btn btn-primary" disabled={create.isPending || !lane}>
          {create.isPending ? "Planning…" : "Review the plan"}
        </button>
        <p className="muted small">
          Nothing is created yet. The plan lists every step, from the DHCP reservation to the hostname and the backup.
        </p>
      </div>
    </form>
  );
}

export function NewContainerPage() {
  const q = useHomelab();
  return (
    <>
      <p className="crumbs">
        <Link to="/homelab">Containers</Link>
      </p>
      <PageHeader title="New container" />
      <Async q={q} label="Loading servers">
        {({ lanes }) => <ContainerForm lanes={lanes} />}
      </Async>
    </>
  );
}
