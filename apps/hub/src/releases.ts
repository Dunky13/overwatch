import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DaemonTarget, ReleaseManifest, type DaemonUpdate } from "@overwatch/protocol";
import type { Env } from "./env.ts";
import { defaultFetch, type FetchLike } from "./http.ts";
import { parseJson } from "./json.ts";

export const Semver = z.string().regex(/^\d+\.\d+\.\d+$/);
const Target = DaemonTarget;
const FileName = z.string().regex(/^[A-Za-z0-9._-]{1,100}$/);
const MAX_BINARY = 64 * 1024 * 1024;
const MAX_SIG = 4096;
const KEEP = 2;

export function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

// Maps a report's host os + arch to a release target; null when we do not ship that platform.
export function targetFor(os: string, arch: string): z.infer<typeof DaemonTarget> | null {
  const cpu =
    arch === "aarch64" || arch === "arm64" ? "aarch64" : arch === "x86_64" || arch === "amd64" ? "x86_64" : null;
  if (!cpu) return null;
  const parsed = Target.safeParse(
    `${cpu}-${os === "macos" ? "apple-darwin" : os === "linux" ? "unknown-linux-musl" : ""}`,
  );
  return parsed.success ? parsed.data : null;
}

// Mirror layout: <dir>/<version>/{manifest.json, <file>, <file>.sig}; a version directory appears atomically once complete.
export type ReleaseStore = {
  versions(): { version: string; manifest: ReleaseManifest }[];
  // Mirrored versions whose manifest is unreadable or invalid (as of the last scan).
  problems(): { version: string; message: string }[];
  latestFor(target: string | null): string | null;
  updateFor(target: z.infer<typeof DaemonTarget>, current: string): DaemonUpdate | null;
  binaryPath(version: string, target: z.infer<typeof DaemonTarget>): string | null;
  // Newest mirrored binary for a target, for unauthenticated first installs.
  bootstrap(
    target: z.infer<typeof DaemonTarget>,
  ): { version: string; path: string; sigPath: string; sha256: string } | null;
};

export function createReleaseStore(dir: string, onProblem: (msg: string) => void = () => {}): ReleaseStore {
  let problems: { version: string; message: string }[] = [];
  const versions = () => {
    if (!existsSync(dir)) return [];
    const found: { version: string; message: string }[] = [];
    const list = readdirSync(dir)
      .flatMap((name) => {
        if (!Semver.safeParse(name).success) return [];
        try {
          return [
            {
              version: name,
              manifest: parseJson(readFileSync(join(dir, name, "manifest.json"), "utf8"), ReleaseManifest),
            },
          ];
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          found.push({ version: name, message });
          onProblem(`release ${name}: unreadable manifest.json: ${message}`);
          return [];
        }
      })
      .toSorted((a, b) => compareSemver(b.version, a.version));
    problems = found;
    return list;
  };
  const latestFor: ReleaseStore["latestFor"] = (target) => {
    const t = Target.safeParse(target);
    return t.success ? (versions().find((v) => v.manifest.targets[t.data])?.version ?? null) : null;
  };
  return {
    versions,
    problems: () => {
      versions();
      return problems;
    },
    latestFor,
    updateFor(target, current) {
      const latest = versions().find((v) => v.manifest.targets[target]);
      const entry = latest?.manifest.targets[target];
      if (!latest || !entry || compareSemver(latest.version, current) <= 0) return null;
      const sig = readFileSync(join(dir, latest.version, `${FileName.parse(entry.file)}.sig`), "utf8").trim();
      return {
        version: latest.version,
        sha256: entry.sha256,
        signature: sig,
        path: `/api/daemon/v1/update/${latest.version}/${target}`,
      };
    },
    bootstrap(target) {
      const latest = versions().find((v) => v.manifest.targets[target]);
      const entry = latest?.manifest.targets[target];
      if (!latest || !entry) return null;
      const path = join(dir, latest.version, FileName.parse(entry.file));
      return existsSync(path) ? { version: latest.version, path, sigPath: `${path}.sig`, sha256: entry.sha256 } : null;
    },
    binaryPath(version, target) {
      const v = Semver.safeParse(version);
      const entry = versions().find((x) => x.version === (v.success ? v.data : ""))?.manifest.targets[target];
      const file = FileName.safeParse(entry?.file);
      if (!entry || !file.success) return null;
      const path = join(dir, version, file.data);
      return existsSync(path) ? path : null;
    },
  };
}

const ReleaseList = z.array(
  z.looseObject({
    tag_name: z.string(),
    draft: z.boolean().default(false),
    // CI publishes Linux-signed releases as pre-releases until the macOS binaries are signed too.
    prerelease: z.boolean().default(false),
    assets: z.array(z.looseObject({ name: z.string(), browser_download_url: z.url() })).default([]),
  }),
);

// Mirrors the newest `daemon-v*` Forgejo release into `env.releasesDir` and keeps the latest two versions.
export function createReleaseMirror(env: Env, fetch: FetchLike = defaultFetch) {
  const cfg = env.releases;
  if (!cfg) return null;
  const { forge } = cfg;
  const origin = new URL(forge.config.url).origin;
  const headers: Record<string, string> = forge.token ? { authorization: `token ${forge.token}` } : {};

  const get = async (url: string, max: number): Promise<Uint8Array> => {
    // Asset URLs come from the release API; never follow them off the forge.
    if (new URL(url).origin !== origin) throw new Error(`asset URL ${url} is not on ${origin}`);
    const res = await fetch(url, { method: "GET", headers, signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`);
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > max) throw new Error(`${url} exceeds ${max} bytes`);
    return buf;
  };

  return {
    async sync(): Promise<string | null> {
      const listUrl = `${origin}/api/v1/repos/${cfg.repo}/releases?limit=20`;
      const list = parseJson(new TextDecoder().decode(await get(listUrl, 4 * 1024 * 1024)), ReleaseList);
      const rel = list
        .flatMap((r) => {
          const v = Semver.safeParse(r.tag_name.replace(/^daemon-v/, ""));
          return !r.draft && !r.prerelease && r.tag_name.startsWith("daemon-v") && v.success
            ? [{ r, version: v.data }]
            : [];
        })
        .toSorted((a, b) => compareSemver(b.version, a.version))[0];
      if (!rel) return null;
      const finalDir = join(env.releasesDir, rel.version);
      if (existsSync(join(finalDir, "manifest.json"))) return rel.version;

      const asset = (name: string) => {
        const a = rel.r.assets.find((x) => x.name === name);
        if (!a) throw new Error(`release ${rel.r.tag_name} has no asset ${name}`);
        return a.browser_download_url;
      };
      const manifestBytes = await get(asset("manifest.json"), 1024 * 1024);
      const manifest = parseJson(new TextDecoder().decode(manifestBytes), ReleaseManifest);
      if (manifest.version !== rel.version)
        throw new Error(`manifest version ${manifest.version} does not match tag ${rel.r.tag_name}`);

      const tmp = join(env.releasesDir, `.tmp-${rel.version}`);
      rmSync(tmp, { recursive: true, force: true });
      mkdirSync(tmp, { recursive: true });
      try {
        for (const entry of Object.values(manifest.targets)) {
          const file = FileName.parse(entry.file);
          const bin = await get(asset(file), MAX_BINARY);
          const digest = createHash("sha256").update(bin).digest("hex");
          if (digest !== entry.sha256) throw new Error(`sha256 mismatch for ${file}`);
          writeFileSync(join(tmp, file), bin, { mode: 0o644 });
          // The signature is passed through byte-for-byte; the daemon verifies it.
          writeFileSync(join(tmp, `${file}.sig`), await get(asset(`${file}.sig`), MAX_SIG));
        }
        writeFileSync(join(tmp, "manifest.json"), manifestBytes);
        renameSync(tmp, finalDir);
      } catch (e) {
        rmSync(tmp, { recursive: true, force: true });
        throw e;
      }
      for (const old of createReleaseStore(env.releasesDir).versions().slice(KEEP)) {
        rmSync(join(env.releasesDir, old.version), { recursive: true, force: true });
      }
      return rel.version;
    },
  };
}
