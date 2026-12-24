import { describe, expect, it } from "vitest";
import { hostFindings, uncheckedHosts } from "../src/hostSecurity.ts";
import { homelabHealth } from "../src/homelab.ts";
import { computeAttention, unpackSnapshots } from "../src/attention.ts";
import { emptySections, listHosts } from "../src/integrations/daemons/hosts.ts";
import { hosts as hostTable } from "../src/db/schema.ts";
import { migrateDb, openDb } from "../src/db/client.ts";
import { migrationsDir, seedSection } from "./helpers.ts";

const now = new Date("2026-12-23T12:00:00Z");
const world = (checks: Record<string, unknown>) => {
  const { db } = openDb(":memory:");
  migrateDb(db, migrationsDir);
  for (const [id, data] of Object.entries(checks)) {
    db.insert(hostTable).values({ id, name: id, roles: "[]", createdAt: now }).run();
    if (data !== null) seedSection(db, id, "security", data);
  }
  return { db, hosts: listHosts(db, now) };
};
const checks = (...list: [string, "ok" | "bad" | "unknown", string[]][]) => ({
  ok: true,
  checks: list.map(([id, state, items]) => ({ id, state, items })),
});

describe("security checks of machines", () => {
  const { db, hosts } = world({
    vega: checks(["ssh-password", "bad", ["PasswordAuthentication yes"]], ["patches", "ok", []]),
    lyra: checks(["open-ports", "unknown", ["permission denied"]], ["from-a-newer-daemon", "bad", ["x"]]),
    mac: null,
  });

  it("turns a failed check into a notice with what was found and the fix, and ignores checks it does not know", () => {
    const found = hostFindings(hosts);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      kind: "host",
      subject: "vega",
      host: { id: "vega", check: "SSH accepts passwords" },
      title: "vega: SSH accepts passwords",
    });
    expect(found[0]?.detail).toMatch(/^Found: PasswordAuthentication yes\. .*PasswordAuthentication no/);
  });

  it("never lets a machine or a check without an answer pass for fine", () => {
    expect(uncheckedHosts(hosts)).toEqual([
      "mac (needs daemon 0.1.6, and one report since)",
      "Service without a login open to the network on lyra (permission denied)",
    ]);
  });

  it("puts one line on Home, whatever the number of notices", () => {
    const { hosts: two, db: other } = world({
      vega: checks(["ssh-password", "bad", ["yes"]], ["patches", "bad", ["2026-08-02"]]),
    });
    const snaps = unpackSnapshots([]);
    const items = computeAttention({
      now,
      snapshots: [],
      statuses: [],
      hosts: two,
      guestsRunningYesterday: new Set(),
      homelab: homelabHealth(other, snaps, two, []),
      pairings: [],
    }).filter((i) => i.kind === "homelab-host");
    expect(items).toMatchObject([
      {
        title: "2 security notices on your machines",
        detail: "vega",
        source: { href: "/homelab?show=host#security" },
      },
    ]);
    expect(homelabHealth(db, snaps, hosts, []).securityUnchecked).toHaveLength(2);
    expect(emptySections().security).toBeNull();
  });
});
