import type { GuestUpdateView } from "@overwatch/protocol";

// Package lists nobody refreshed for this long say little about what is waiting. Overwatch only reads them.
const LISTS_STALE_DAYS = 14;

const hasUpdate = (u: GuestUpdateView): boolean => (u.os?.pending ?? 0) > 0 || u.appUpdate;

export const staleLists = (u: GuestUpdateView, now = Date.now()): boolean =>
  u.os !== null && (u.os.listsAt === null || now - Date.parse(u.os.listsAt) > LISTS_STALE_DAYS * 86_400_000);

// The node's daemon checks every hour; when it stops, the hub keeps showing its last answer.
const CHECK_OLD_MS = 3 * 3_600_000;
export const oldCheck = (u: GuestUpdateView, now = Date.now()): boolean => now - Date.parse(u.checkedAt) > CHECK_OLD_MS;

/** Something is waiting, or the check says too little to call it up to date. */
export const needsLook = (u: GuestUpdateView): boolean =>
  hasUpdate(u) || staleLists(u) || oldCheck(u) || u.error !== null;

export const updateSummary = (u: GuestUpdateView): string | null => {
  if (!u.os?.pending) return null;
  const n = `${u.os.pending} ${u.os.pending === 1 ? "package" : "packages"}`;
  return u.os.security ? `${n}, ${u.os.security} security` : n;
};
