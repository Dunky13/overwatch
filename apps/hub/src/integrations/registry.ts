import { daemons } from "./daemons/index.ts";
import { forges } from "./forges/index.ts";
import { k3s } from "./k3s/index.ts";
import { opnsense } from "./opnsense/index.ts";
import { printer } from "./printer/index.ts";
import { printer3d } from "./printer3d/index.ts";
import { proxmox } from "./proxmox/index.ts";
import { tailscale } from "./tailscale/index.ts";
import type { Deps, Integration, IntegrationRuntime } from "./types.ts";

// Adding an integration = one folder + one line here.
export const INTEGRATIONS: Integration[] = [daemons, proxmox, opnsense, forges, k3s, tailscale, printer, printer3d];

export function createRuntimes(deps: Deps): IntegrationRuntime[] {
  return INTEGRATIONS.map((i) => i.create(deps));
}

// Polls every configured module on its own interval; first poll runs immediately.
export function startScheduler(runtimes: IntegrationRuntime[]): () => void {
  const timers = runtimes
    .filter((r) => r.configured)
    .map((r) => {
      void r.poll();
      return setInterval(() => void r.poll(), r.pollIntervalSec * 1000);
    });
  return () => timers.forEach(clearInterval);
}
