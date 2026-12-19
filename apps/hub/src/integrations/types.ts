import type { IntegrationSnapshot } from "@overwatch/protocol";
import type { Db } from "../db/client.ts";
import type { Env } from "../env.ts";
import type { EventBus } from "../events.ts";
import type { FetchLike, HttpClient } from "../http.ts";
import type { ReleaseStore } from "../releases.ts";
import type { Sample } from "../metrics.ts";

export type IntegrationId = IntegrationSnapshot["id"];
export type SnapshotData<Id extends IntegrationId> = Extract<IntegrationSnapshot, { id: Id }>["data"];

export type Deps = {
  env: Env;
  db: Db;
  fetch: FetchLike;
  bus: EventBus;
  now: () => Date;
  // Mirrored daemon releases (only the daemons module looks at them).
  releases?: Pick<ReleaseStore, "problems">;
};

export type PollCtx = Deps & { previous: IntegrationSnapshot | null; previousAt: Date | null };

export type Configured<C> = { ok: true; client: C } | { ok: false; reason: string };

export type IntegrationDef<Id extends IntegrationId, C> = {
  id: Id;
  name: string;
  pollIntervalSec: number;
  configure(deps: Deps): Configured<C>;
  poll(client: C, ctx: PollCtx): Promise<SnapshotData<Id>>;
  metrics?(data: SnapshotData<Id>, ctx: PollCtx): Sample[];
  // HTTP client other modules (actions) may write through.
  http?(client: C): HttpClient | null;
};

// Type-erased runtime of one configured (or not configured) module.
export type IntegrationRuntime = {
  id: IntegrationId;
  name: string;
  pollIntervalSec: number;
  configured: boolean;
  reason: string | null;
  http: HttpClient | null;
  poll(): Promise<void>;
};

export type Integration = { id: IntegrationId; create(deps: Deps): IntegrationRuntime };
