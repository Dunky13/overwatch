import type { Finding, Severity } from "@overwatch/protocol";
import type { listHosts } from "./integrations/daemons/hosts.ts";

type Hosts = Pick<ReturnType<typeof listHosts>[number], "sections" | "summary">[];

// First daemon that runs the security checks.
const SECURITY_DAEMON = "0.1.6";

// What a failed check means and how to fix it. The daemon only reports what it found (daemon/src/collectors/security.rs).
const CHECKS: Record<string, { title: string; severity: Severity; fix: string }> = {
  "ssh-password": {
    title: "SSH accepts passwords",
    severity: "warn",
    fix: "Anyone who can reach SSH can guess passwords. Make sure your key works, then set PasswordAuthentication no and KbdInteractiveAuthentication no in /etc/ssh/sshd_config.d and reload sshd.",
  },
  "ssh-root": {
    title: "SSH lets root log in with a password",
    severity: "warn",
    fix: "Set PermitRootLogin prohibit-password, or no, in /etc/ssh/sshd_config.d and reload sshd.",
  },
  "ssh-key-passphrase": {
    title: "SSH keys without a passphrase",
    severity: "warn",
    fix: "Any program that runs as you can copy and use them. Add a passphrase with ssh-keygen -p -f <key>. For a key a tool needs unattended, restrict it on the server (from= and command= in authorized_keys). Delete keys you no longer use.",
  },
  "kube-credentials": {
    title: "Kubernetes login stored on disk",
    severity: "warn",
    fix: "Whoever copies this file controls the cluster. Use a short-lived login (kubelogin), or keep the production context out of the default file.",
  },
  "aws-credentials": {
    title: "S3 or AWS keys stored in plain text",
    severity: "warn",
    fix: "Move them to a keychain or secret manager (for example aws-vault) and hand them to a command only when it needs them.",
  },
  "github-token": {
    title: "GitHub token can do more than it needs",
    severity: "warn",
    fix: "A stolen token with these rights can add its own key, or delete repositories. Remove each with gh auth refresh -h github.com --remove-scopes <scope>.",
  },
  "agent-bypass": {
    title: "Agents can skip permission questions without asking you",
    severity: "info",
    fix: 'Set "skipDangerousModePermissionPrompt": false in ~/.claude/settings.json, so bypass mode is a choice each time.',
  },
  "agent-secrets": {
    title: "Agents may read folders with credentials",
    severity: "info",
    fix: 'Add a rule such as "Read(~/.ssh/**)" for each folder to permissions.deny in ~/.claude/settings.json. Turn on the sandbox too: the rule alone does not stop shell commands.',
  },
  patches: {
    title: "No packages installed for a long time",
    severity: "warn",
    fix: "The date is the last time a package changed. Install the updates, or turn on unattended-upgrades for security updates.",
  },
  reboot: {
    title: "Waiting for a restart",
    severity: "info",
    fix: "Updates are installed but the old kernel still runs. Restart the machine when it suits you.",
  },
  "open-ports": {
    title: "Service without a login open to the network",
    severity: "warn",
    fix: "These have no password by default. Bind the service to 127.0.0.1, or put a login or firewall rule in front of it.",
  },
  "k3s-kubeconfig": {
    title: "Every user can read the cluster admin login",
    severity: "warn",
    fix: "Run chmod 600 on the file and set write-kubeconfig-mode to 0600 in the k3s config, or k3s puts it back.",
  },
};

export const hostFindings = (hosts: Hosts): Omit<Finding, "acknowledged">[] =>
  hosts.flatMap(({ summary: h, sections }) =>
    (sections.security?.ok ? sections.security.checks : []).flatMap((c) => {
      const about = CHECKS[c.id];
      if (!about || c.state !== "bad") return [];
      return [
        {
          key: `host:${h.id}:${c.id}:${c.items.join(",")}`,
          kind: "host" as const,
          subject: h.name,
          vmid: null,
          host: { id: h.id, check: about.title },
          severity: about.severity,
          title: `${h.name}: ${about.title}`,
          detail: `Found: ${c.items.join(", ")}. ${about.fix}`,
        },
      ];
    }),
  );

/** Machines and checks that say nothing yet, so an empty list is not taken for a clean bill. */
export function uncheckedHosts(hosts: Hosts): string[] {
  const out: string[] = [];
  const none = hosts.filter((h) => !h.sections.security).map((h) => h.summary.name);
  if (none.length > 0) out.push(`${none.join(", ")} (needs daemon ${SECURITY_DAEMON}, and one report since)`);
  for (const { summary: h, sections } of hosts) {
    const s = sections.security;
    if (s && !s.ok) out.push(`${h.name} (${s.error})`);
    for (const c of s?.ok ? s.checks : [])
      if (c.state === "unknown") out.push(`${CHECKS[c.id]?.title ?? c.id} on ${h.name} (${c.items.join(", ")})`);
  }
  return out;
}
