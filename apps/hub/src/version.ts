import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { parseJson } from "./json.ts";

// Injected by scripts/build.ts (esbuild define); absent when running from source with tsx.
declare const __GIT_SHA__: string | undefined;

function gitSha(): string {
  if (typeof __GIT_SHA__ === "string") return __GIT_SHA__;
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: import.meta.dirname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown"; // not a git checkout
  }
}

const Pkg = z.object({ version: z.string() });
export const HUB_VERSION = parseJson(readFileSync(new URL("../package.json", import.meta.url), "utf8"), Pkg).version;
export const HUB_GIT_SHA = gitSha();
