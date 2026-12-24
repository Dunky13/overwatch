import type { Lane } from "./env.ts";
import { PlanError } from "./actions/types.ts";
import type { KeaReservation } from "./integrations/opnsense/index.ts";

export const MIN_N = 4;
export const MAX_N = 99;

export const PLAN_OUI = "02:ab:cd:00:";
export const laneSubnet = (vlan: number): string => `10.100.${vlan}.0/24`;

// CTID LNN <-> 10.100.L.NN <-> 02:ab:cd:00:0L:NN on VLAN L. The decimal octet is used as a literal hex pair, so only
// 04..99 is valid.
export function deriveIdentity(vlan: number, n: number) {
  if (!Number.isInteger(vlan) || vlan < 1 || vlan > 9)
    throw new PlanError(`identity convention is only valid for VLAN 1..9, got ${vlan}`);
  if (!Number.isInteger(n) || n < MIN_N || n > MAX_N)
    throw new PlanError(`identity convention is only valid for 04..99, got ${n}`);
  return {
    n,
    ctid: vlan * 100 + n,
    ip: `10.100.${vlan}.${n}`,
    mac: `${PLAN_OUI}0${vlan}:${String(n).padStart(2, "0")}`,
  };
}

/** The lane and identity a CTID belongs to, or null when it is outside every lane's range. */
export function identityOf(vmid: number, lanes: readonly Lane[]) {
  const n = vmid % 100;
  const lane = lanes.find((l) => l.vlan === Math.floor(vmid / 100));
  return lane && n >= MIN_N ? { lane, ...deriveIdentity(lane.vlan, n) } : null;
}

export type Allocation = ReturnType<typeof deriveIdentity> & { reclaim: KeaReservation | null };

// Lowest N whose CTID is unused by any CT/VM (stopped included) and whose Kea state is free or reclaimable.
export function allocate(
  vlan: number,
  usedVmids: ReadonlySet<number>,
  reservations: readonly KeaReservation[],
): Allocation {
  for (let n = MIN_N; n <= MAX_N; n++) {
    const id = deriveIdentity(vlan, n);
    if (usedVmids.has(id.ctid)) continue;
    const atIp = reservations.find((r) => r.ip === id.ip);
    if (atIp && atIp.mac !== id.mac) continue; // someone else owns this address: skip, never steal
    if (reservations.some((r) => r.mac === id.mac && r.ip !== id.ip)) continue; // convention MAC already bound elsewhere
    return { ...id, reclaim: atIp ?? null };
  }
  throw new PlanError(
    `no free slot on VLAN ${vlan} (all CTIDs ${vlan}0${MIN_N}..${vlan}${MAX_N} are used or owned by other MACs)`,
    409,
  );
}
