// Bundles the hub to dist/server.js, embedding the git sha and package version.
import { execFileSync } from "node:child_process";
import { build } from "esbuild";

let sha = "unknown"; // only when not in a git checkout
try {
  sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
} catch {}

await build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  outfile: "dist/server.js",
  external: ["better-sqlite3"],
  define: { __GIT_SHA__: JSON.stringify(sha) },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
console.log(`built dist/server.js (git ${sha})`);
