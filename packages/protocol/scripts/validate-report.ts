// Reads one DaemonReport JSON document on stdin; exits 1 with readable errors if it does not parse.
import { readFileSync } from "node:fs";
import { z } from "zod";
import { DaemonReport } from "../src/daemon.ts";

const text = readFileSync(0, "utf8");
let result: ReturnType<typeof DaemonReport.safeParse>;
try {
  result = DaemonReport.safeParse(JSON.parse(text));
} catch (e) {
  console.error(`invalid JSON on stdin: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
}
if (!result.success) {
  console.error("DaemonReport validation failed:");
  console.error(z.prettifyError(result.error));
  process.exit(1);
}
console.log(`ok: report from ${result.data.host.hostname}`);
