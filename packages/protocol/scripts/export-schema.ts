// Writes the JSON Schema of DaemonReport for the Rust daemon's contract tests.
import { mkdirSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { DaemonReport } from "../src/daemon.ts";

const out = new URL("../schema/daemon-report.schema.json", import.meta.url);
mkdirSync(new URL("../schema/", import.meta.url), { recursive: true });
writeFileSync(out, `${JSON.stringify(z.toJSONSchema(DaemonReport, { io: "input" }), null, 2)}\n`);
console.log(`wrote ${out.pathname}`);
