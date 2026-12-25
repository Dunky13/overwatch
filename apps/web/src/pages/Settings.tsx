import { useState, type FormEvent } from "react";
import { Link } from "react-router";
import type { z } from "zod";
import type { EnrolHostResponse } from "@overwatch/protocol";
import { errorMessage } from "../api.ts";
import { sentence } from "../format.ts";
import { useLinkedRow } from "../links.tsx";
import { useAlerts, useEnrolHost, useHealth, useIntegrations, useSendTestAlert } from "../queries.ts";
import { useTheme } from "../theme.ts";
import { DiscoveredStrip, NotMonitored, RoleChips, ROLES } from "../onboarding.tsx";
import { Async, Badge, CopyButton, PageHeader, Section, Time } from "../ui.tsx";

const isRole = (r: string): r is (typeof ROLES)[number] => ROLES.some((x) => x === r);
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

export const daemonConfig = (hubUrl: string, roles: string[], executor: boolean): string =>
  [
    `hub_url = "${hubUrl}"`,
    `token_file = "~/.config/overwatch/token"`,
    `roles = [${roles.map((r) => `"${r}"`).join(", ")}]`,
    ...(executor ? ["", "[executor]", "enabled = true", `scripts_dir = "/usr/local/community-scripts"`] : []),
  ].join("\n");

// One command on the host: deploy/install-daemon.sh writes the config and the 0600 token file, then installs the
// systemd (Linux) or launchd (macOS) unit. The token travels via env, never inside the config file.
export const installCommand = (hubUrl: string, token: string, roles: string[], system: boolean): string =>
  `OVERWATCH_HUB_URL='${hubUrl}' OVERWATCH_TOKEN='${token}' OVERWATCH_ROLES='${roles.map((r) => `"${r}"`).join(", ") || '"workstation"'}' ${system ? "sudo " : ""}deploy/install-daemon.sh ./overwatchd${system ? " --system" : ""}`;

function Enrol() {
  const m = useEnrolHost();
  const [name, setName] = useState("");
  const [roles, setRoles] = useState<string[]>([]);
  const [executor, setExecutor] = useState(false);
  const valid = NAME_RE.test(name);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    m.mutate({ name, roles: ROLES.filter((r) => roles.includes(r)), executor });
  };
  const done: z.infer<typeof EnrolHostResponse> | undefined = m.data;
  if (done)
    return (
      <div className="enrolled">
        <p className="banner banner-warn" role="alert">
          <strong>Copy this token now.</strong> It is shown once and only its hash is stored.
        </p>
        <p>
          Machine <strong>{done.host.name}</strong> created.
        </p>
        <label className="field">
          <span>Token</span>
          <input readOnly value={done.token} className="mono" onFocus={(e) => e.currentTarget.select()} />
        </label>
        <p>
          <CopyButton text={done.token} label="Copy token" />
        </p>
        <h3>On the machine</h3>
        <p className="muted">
          1. Copy the signed <code>overwatchd</code> binary and <code>deploy/install-daemon.sh</code> to the machine and
          run this next to them (macOS, or a user install on Linux):
        </p>
        <pre className="mono small">{installCommand(window.location.origin, done.token, done.host.roles, false)}</pre>
        <CopyButton
          text={installCommand(window.location.origin, done.token, done.host.roles, false)}
          label="Copy install command"
        />
        <p className="muted">Linux system service (systemd, as root), same command with sudo and --system:</p>
        <pre className="mono small">{installCommand(window.location.origin, done.token, done.host.roles, true)}</pre>
        <CopyButton
          text={installCommand(window.location.origin, done.token, done.host.roles, true)}
          label="Copy system command"
        />
        <p className="muted">
          2. The installer writes this config (<code>~/.config/overwatch/daemon.toml</code>, or{" "}
          <code>/etc/overwatch/daemon.toml</code> for system installs) and a 0600 token file, then installs the systemd
          or launchd unit:
        </p>
        <pre className="mono small">{daemonConfig(window.location.origin, done.host.roles, done.host.executor)}</pre>
        <p className="muted">
          3. The host appears under <Link to="/hosts">Machines</Link> after its first report.
        </p>
        <p>
          <button type="button" className="btn" onClick={() => m.reset()}>
            I saved the token, enrol another
          </button>
        </p>
      </div>
    );
  return (
    <form className="form" onSubmit={submit} noValidate>
      <label className="field">
        <span>
          Host name <span className="muted">lowercase letters, digits, . _ -</span>
        </span>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={name !== "" && !valid}
        />
        {name !== "" && !valid ? (
          <span className="field-error" role="alert">
            Use lowercase letters, digits, dot, underscore or dash, starting with a letter or digit.
          </span>
        ) : null}
      </label>
      <fieldset>
        <legend>Roles</legend>
        <div className="check-row">
          {ROLES.map((r) => (
            <label key={r} className="check">
              <input
                type="checkbox"
                checked={roles.includes(r)}
                onChange={(e) => setRoles(e.target.checked ? [...roles, r] : roles.filter((x) => x !== r))}
              />{" "}
              {r}
            </label>
          ))}
        </div>
      </fieldset>
      <label className="check">
        <input type="checkbox" checked={executor} onChange={(e) => setExecutor(e.target.checked)} /> Executor (runs
        install jobs, Proxmox machine only)
      </label>
      {m.isError ? (
        <p className="banner banner-bad" role="alert">
          {errorMessage(m.error)}
        </p>
      ) : null}
      <button type="submit" className="btn btn-primary" disabled={!valid || m.isPending}>
        {m.isPending ? "Enrolling…" : "Enrol machine"}
      </button>
    </form>
  );
}

const oneLiner = (origin: string, roles: string): string =>
  `curl -fsSL ${origin}/install.sh | sh${roles ? ` -s -- --roles ${roles}` : ""}`;

function OneLiner() {
  const [roles, setRoles] = useState<string[]>([]);
  const cmd = oneLiner(window.location.origin, roles.join(","));
  return (
    <>
      <RoleChips value={roles.filter(isRole)} onChange={setRoles} label="Roles for the new machine" />
      <pre className="mono small">{cmd}</pre>
      <CopyButton text={cmd} label="Copy install command" />
    </>
  );
}

const SEVERITY_LABEL = { critical: "critical items", warn: "warnings and critical items", info: "every item" } as const;

export function PhoneAlerts() {
  const q = useAlerts();
  const test = useSendTestAlert();
  if (q.isError) return <p className="muted">Alert status unavailable: {q.error.message}</p>;
  if (q.isPending) return <p className="muted">Loading…</p>;
  const a = q.data;
  if (!a.configured)
    return (
      <p className="muted">
        {a.missing.length > 0 ? `Off: ${a.missing.join(", ")} not set. ` : "Off. "}
        Set HA_URL, HA_TOKEN (a Home Assistant long-lived access token) and ALERT_NOTIFY_SERVICE (e.g. mobile_app_pixel)
        in the hub environment to get new Attention items on your phone.
      </p>
    );
  return (
    <>
      <dl className="facts">
        <div>
          <dt>Sends to</dt>
          <dd className="mono">notify.{a.service}</dd>
        </div>
        <div>
          <dt>Alerts on</dt>
          <dd>{SEVERITY_LABEL[a.minSeverity]}</dd>
        </div>
        <div>
          <dt>Last check</dt>
          <dd>{a.lastRunAt ? <Time iso={a.lastRunAt} /> : <span className="muted">starts 90 s after the hub</span>}</dd>
        </div>
        <div>
          <dt>Last alert</dt>
          <dd>
            <Time iso={a.lastSentAt} />
          </dd>
        </div>
        <div>
          <dt>Last error</dt>
          <dd>
            {a.lastError ? (
              <>
                <Badge tone="bad">{a.lastError}</Badge>
                <span className="muted small block">
                  <Time iso={a.lastErrorAt} />
                </span>
              </>
            ) : (
              <span className="muted">none</span>
            )}
          </dd>
        </div>
      </dl>
      <p className="btn-row">
        <button type="button" className="btn" disabled={test.isPending} onClick={() => test.mutate()}>
          {test.isPending ? "Sending…" : "Send test notification"}
        </button>
        <span role="status" className="muted small">
          {test.isSuccess ? "Sent. Check your phone." : test.isError ? errorMessage(test.error) : ""}
        </span>
      </p>
    </>
  );
}

const THEMES = [
  ["dark", "Dark"],
  ["light", "Light"],
  ["system", "Follow the device"],
] as const;

function Appearance() {
  const [theme, setTheme] = useTheme();
  return (
    <div className="seg" role="group" aria-label="Theme">
      {THEMES.map(([id, label]) => (
        <button key={id} type="button" aria-pressed={theme === id} onClick={() => setTheme(id)}>
          {label}
        </button>
      ))}
    </div>
  );
}

function HubVersion() {
  const health = useHealth();
  return (
    <p className="muted small group">
      {health.data
        ? `Overwatch ${health.data.version} (${health.data.gitSha.slice(0, 7)})`
        : health.isError
          ? "Overwatch version unavailable"
          : null}
    </p>
  );
}

export function SettingsPage() {
  const linked = useLinkedRow("connection");
  const q = useIntegrations();
  return (
    <>
      <PageHeader title="Settings" />
      <Section title="Appearance">
        <Appearance />
      </Section>
      <Section title="Connections">
        <Async q={q} label="Loading integrations">
          {({ integrations }) => (
            <ul className="rows">
              {integrations.map((i) => (
                <li key={i.id} className="row pair-row" {...linked(i.id)}>
                  <span className="row-main">
                    <strong>{i.name}</strong>
                    <span className="muted small">
                      {i.status === "not-configured" ? (
                        i.reason === "not started" ? (
                          "Waiting for the first poll."
                        ) : (
                          sentence(i.reason ?? "Missing configuration")
                        )
                      ) : (
                        <>
                          {i.lastError ? `${i.lastError}. ` : null}Read <Time iso={i.lastPollAt} />, every{" "}
                          {i.pollIntervalSec} s
                        </>
                      )}
                    </span>
                  </span>
                  <span className="pair-end">
                    <Badge tone={i.status === "ok" ? "ok" : i.status === "error" ? "bad" : "muted"}>
                      {i.status === "not-configured" ? "Not set up" : i.status === "ok" ? "OK" : "Error"}
                    </Badge>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Async>
      </Section>
      <Section title="Phone alerts">
        <PhoneAlerts />
      </Section>
      <DiscoveredStrip />
      <Section title="Add a machine" aside={<span className="muted small">Run on the machine</span>}>
        <p className="muted">
          The hub serves an installer. Run this on the machine; it installs the signed daemon, pairs with this hub and
          shows a code to approve above.
        </p>
        <OneLiner />
      </Section>
      <Section title="Not monitored">
        <NotMonitored />
      </Section>
      <Section
        title="Manual enrolment"
        aside={<span className="muted small">Create a machine and its token first</span>}
      >
        <details>
          <summary>Enrol without pairing</summary>
          <Enrol />
        </details>
      </Section>
      <HubVersion />
    </>
  );
}
