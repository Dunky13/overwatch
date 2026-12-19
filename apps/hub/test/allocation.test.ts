import { describe, expect, it } from "vitest";
import { allocate, deriveIdentity } from "../src/actions/communityScripts.ts";
import type { KeaReservation } from "../src/integrations/opnsense/index.ts";

const resv = (n: number, mac: string, hostname = "old"): KeaReservation => ({
  uuid: `u${n}`,
  subnet: "s",
  ip: `10.100.80.${n}`,
  mac,
  hostname,
  description: null,
});
const conv = (n: number) => `02:ab:cd:00:06:${String(n).padStart(2, "0")}`;

describe("identity convention", () => {
  it("maps N to CTID, IP and MAC with the decimal octet as a literal hex pair", () => {
    expect(deriveIdentity(7)).toEqual({ n: 7, ctid: 607, ip: "10.100.80.7", mac: "02:ab:cd:00:06:07" });
    expect(deriveIdentity(99).mac).toBe("02:ab:cd:00:06:99");
  });
  it("rejects N outside 04..99", () => {
    for (const n of [0, 3, 100, 120, -1, 4.5]) expect(() => deriveIdentity(n)).toThrow(/04\.\.99/);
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
