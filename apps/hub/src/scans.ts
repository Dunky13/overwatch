import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { asc, desc, eq } from "drizzle-orm";
import type { z } from "zod";
import { ScanFormat, type ScanFile } from "@overwatch/protocol";
import type { Db } from "./db/client.ts";
import { scans } from "./db/schema.ts";
import type { ScannedDoc } from "./scan.ts";

export const RETENTION_MS = 7 * 24 * 3600_000;
export const MAX_STORE_BYTES = 500 * 1_000_000;

type Row = typeof scans.$inferSelect;
const EXT: Record<z.infer<typeof ScanFormat>, string> = { "application/pdf": "pdf", "image/jpeg": "jpg" };
const STORED_NAME = /^[0-9a-f-]{36}\.(pdf|jpg)$/;
const ORPHAN_GRACE_MS = 10 * 60_000;
const pad = (n: number) => String(n).padStart(2, "0");

// Stored scans: bytes in `<dir>/<random id>.<ext>` (0600), metadata in the `scans` table. File names never come from
// the request; the display name is generated here from the scan time.
export function createScanStore(db: Db, dir: string, now: () => Date, warn: (msg: string) => void = () => {}) {
  const pathOf = (r: Pick<Row, "id" | "mime">) => join(dir, `${r.id}.${EXT[ScanFormat.parse(r.mime)]}`);
  const toFile = (r: Row): z.infer<typeof ScanFile> => ({
    id: r.id,
    name: r.name,
    mime: ScanFormat.parse(r.mime),
    bytes: r.bytes,
    pages: r.pages,
    summary: r.summary,
    createdAt: r.createdAt.toISOString(),
  });
  const dropFile = (r: Row) => rm(pathOf(r), { force: true });

  const store = {
    list: (): z.infer<typeof ScanFile>[] =>
      db
        .select()
        .from(scans)
        .orderBy(desc(scans.createdAt))
        .all()
        .flatMap((r) => (ScanFormat.safeParse(r.mime).success ? [toFile(r)] : [])),
    get: (id: string): Row | undefined => db.select().from(scans).where(eq(scans.id, id)).get(),
    pathOf,
    read: (r: Row): Promise<Buffer> => readFile(pathOf(r)),
    async add(docs: ScannedDoc[], summary: string): Promise<z.infer<typeof ScanFile>[]> {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const at = now();
      const stamp = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
      const rows: Row[] = [];
      for (const [i, d] of docs.entries()) {
        const row: Row = {
          id: randomUUID(),
          name: `scan-${stamp}${docs.length > 1 ? `-${i + 1}` : ""}.${EXT[d.mime]}`,
          mime: d.mime,
          bytes: d.data.length,
          pages: d.pages,
          summary,
          createdAt: at,
        };
        await writeFile(pathOf(row), d.data, { mode: 0o600, flag: "wx" });
        db.insert(scans).values(row).run();
        rows.push(row);
      }
      await store.prune();
      return rows.map(toFile);
    },
    async remove(id: string): Promise<boolean> {
      const r = store.get(id);
      if (!r) return false;
      db.delete(scans).where(eq(scans.id, id)).run();
      await dropFile(r);
      return true;
    },
    // Older than 7 days, then oldest first until the total fits under 500 MB; then files without a row (a crash between
    // writing the file and inserting its row). A file is only an orphan once it is older than a scan can take to write.
    async prune(): Promise<void> {
      const all = db.select().from(scans).orderBy(asc(scans.createdAt)).all();
      // A row whose mime is not a known format must not stop retention: drop it, whatever extension its file has.
      const rows = all.filter((r) => ScanFormat.safeParse(r.mime).success);
      for (const r of all.filter((r) => !ScanFormat.safeParse(r.mime).success)) {
        warn(`removing scan ${r.id} with unknown mime ${JSON.stringify(r.mime)}`);
        db.delete(scans).where(eq(scans.id, r.id)).run();
        await Promise.all(Object.values(EXT).map((ext) => rm(join(dir, `${r.id}.${ext}`), { force: true })));
      }
      const cutoff = now().getTime() - RETENTION_MS;
      let total = rows.reduce((n, r) => n + r.bytes, 0);
      const kept = new Set(rows.map((r) => `${r.id}.${EXT[ScanFormat.parse(r.mime)]}`));
      for (const r of rows) {
        if (r.createdAt.getTime() >= cutoff && total <= MAX_STORE_BYTES) break;
        total -= r.bytes;
        kept.delete(`${r.id}.${EXT[ScanFormat.parse(r.mime)]}`);
        db.delete(scans).where(eq(scans.id, r.id)).run();
        await dropFile(r);
      }
      for (const name of await readdir(dir).catch(() => [])) {
        if (!STORED_NAME.test(name) || kept.has(name)) continue;
        const info = await stat(join(dir, name)).catch(() => null);
        if (info && Date.now() - info.mtimeMs > ORPHAN_GRACE_MS) await rm(join(dir, name), { force: true });
      }
    },
  };
  return store;
}
export type ScanStore = ReturnType<typeof createScanStore>;
