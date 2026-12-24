import { describe, expect, it } from "vitest";
import { allocate as allocateOn, deriveIdentity, identityOf } from "../src/lanes.ts";
import type { KeaReservation } from "../src/integrations/opnsense/index.ts";

const resv = (n: number, mac: string, hostname = "old"): KeaReservation => ({
  uuid: `u${n}`,
  subnet: "s",
  ip: `10.100.6.${n}`,
  mac,
  hostname,
  description: null,
});
const conv = (n: number) => `02:ab:cd:00:06:${String(n).padStart(2, "0")}`;

const allocate = (used: ReadonlySet<number>, r: readonly KeaReservation[]) => allocateOn(6, used, r);

describe("identity convention", () => {
  it("maps N to CTID, IP and MAC with the decimal octet as a literal hex pair", () => {
    expect(deriveIdentity(6, 7)).toEqual({ n: 7, ctid: 607, ip: "10.100.6.7", mac: "02:ab:cd:00:06:07" });
    expect(deriveIdentity(6, 99).mac).toBe("02:ab:cd:00:06:99");
  });
  it("rejects N outside 04..99", () => {
    for (const n of [0, 3, 100, 120, -1, 4.5]) expect(() => deriveIdentity(6, n)).toThrow(/04\.\.99/);
  });
  it("uses the VLAN of the lane, 1..9 only", () => {
    expect(deriveIdentity(8, 12)).toEqual({ n: 12, ctid: 812, ip: "10.100.8.12", mac: "02:ab:cd:00:08:12" });
    for (const vlan of [0, 10, 6.5]) expect(() => deriveIdentity(vlan, 12)).toThrow(/VLAN 1\.\.9/);
  });
  it("finds the lane a CTID belongs to", () => {
    const lanes = [
      { node: "a", vlan: 6, bridge: "vmbr2" },
      { node: "b", vlan: 8, bridge: "vmbr0" },
    ];
    expect(identityOf(812, lanes)).toMatchObject({ ip: "10.100.8.12", lane: { node: "b" } });
    for (const vmid of [100, 200, 603, 1712]) expect(identityOf(vmid, lanes)).toBeNull();
  });
});

describe("allocation", () => {
  it("picks the lowest free N", () => {
    expect(allocate(new Set(), []).ctid).toBe(604);
  });
  it("skips CTIDs used by stopped containers and VMs (anything Proxmox lists)", () => {
    const a = allocate(new Set([604, 605, 607]), []);
    expect(a.ctid).toBe(606);
    expect(a.reclaim).toBeNull();
  });
  it("never leaves the 04..99 range", () => {
    const all = new Set(Array.from({ length: 96 }, (_, i) => 604 + i));
    expect(() => allocate(all, [])).toThrow(/no free slot/);
  });
  it("reclaims a stale reservation that carries the exact convention MAC", () => {
    const a = allocate(new Set(), [resv(4, conv(4), "oldapp")]);
    expect(a.ctid).toBe(604);
    expect(a.reclaim?.hostname).toBe("oldapp");
  });
  it("skips (never steals) an address reserved under a foreign MAC", () => {
    const a = allocate(new Set(), [resv(4, "aa:bb:cc:dd:ee:ff")]);
    expect(a.ctid).toBe(605);
    expect(a.reclaim).toBeNull();
  });
  it("skips N when the convention MAC is already bound to another IP", () => {
    expect(allocate(new Set(), [resv(50, conv(4))]).ctid).toBe(605);
  });
});
