import type { FastifyPluginAsync } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  ActionIdParam,
  ActionList,
  ApiError,
  ExecuteRequest,
  ExecutionResult,
  Plan,
  PlanIdParam,
  PlanRequest,
} from "@overwatch/protocol";
import { actionContext, type AppDeps } from "../app.ts";
import { createPlan, executePlan, failPlan, getPlan, listPlans } from "../actions/engine.ts";
import { PlanError } from "../actions/types.ts";
import { actorOf } from "./guards.ts";

const EXECUTE_WAIT_MS = 20_000;

export const actionRoutes: FastifyPluginAsync<{ deps: AppDeps }> = async (instance, { deps }) => {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const ctx = () => actionContext(deps);

  app.get("/api/actions", { schema: { response: { 200: ActionList } } }, async () => ({
    dryRun: deps.env.dryRun,
    actions: deps.actions.map((a) => {
      const reason = a.unavailable(ctx());
      return {
        id: a.id,
        name: a.name,
        description: a.description,
        integration: a.integration,
        inputSchema: a.inputSchema,
        available: reason === null,
        unavailableReason: reason,
      };
    }),
  }));

  app.get("/api/actions/plans", { schema: { response: { 200: z.object({ plans: z.array(Plan) }) } } }, async () => ({
    plans: listPlans(deps.db, deps.now()),
  }));

  app.get(
    "/api/actions/plans/:planId",
    { schema: { params: PlanIdParam, response: { 200: Plan, 404: ApiError } } },
    async (req, reply) => {
      return (
        getPlan(deps.db, req.params.planId, deps.now()) ??
        reply.status(404).send({ statusCode: 404, error: "Not Found", message: "No such plan" })
      );
    },
  );

  app.post(
    "/api/actions/:id/plan",
    {
      schema: {
        params: ActionIdParam,
        body: PlanRequest,
        response: { 200: Plan, 404: ApiError, 409: ApiError, 422: ApiError, 502: ApiError },
      },
    },
    async (req) => {
      const action = deps.actions.find((a) => a.id === req.params.id);
      if (!action) throw new PlanError("No such action", 404);
      try {
        return await createPlan(deps.db, action, req.body.input, ctx(), actorOf(req), deps.bus);
      } catch (e) {
        req.log.warn({ err: e }, `planning ${action.id} failed`);
        throw e;
      }
    },
  );

  app.post(
    "/api/actions/plans/:planId/execute",
    {
      schema: {
        params: PlanIdParam,
        body: ExecuteRequest,
        response: { 200: ExecutionResult, 404: ApiError, 409: ApiError, 422: ApiError },
      },
    },
    async (req) => {
      const planId = req.params.planId;
      const run = executePlan(
        deps.db,
        ctx(),
        deps.actions.find((a) => a.id === getPlan(deps.db, planId, deps.now())?.actionId),
        planId,
        {
          confirmation: req.body.confirmation,
          reclaimConfirmation: req.body.reclaimConfirmation,
          actor: actorOf(req),
        },
        deps.bus,
      );
      // Long executor steps keep running server-side; return progress after a while (poll GET /actions/plans/:id).
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<{ done: false }>((resolve) => {
        timer = setTimeout(() => resolve({ done: false }), deps.executeWaitMs ?? EXECUTE_WAIT_MS);
      });
      const early = await Promise.race([run.then((r) => ({ done: true as const, r })), timeout]).finally(() =>
        clearTimeout(timer),
      );
      if (early.done) return early.r;
      // Still running: keep going in the background. A failure after the response was sent is logged and persisted.
      run.catch((e: unknown) => {
        // A PlanError is a rejection of *this* request (plan already finished, wrong confirmation, ...):
        // it must never touch the plan another execution owns.
        if (e instanceof PlanError) {
          req.log.warn({ err: e }, `late execute request for plan ${planId} rejected`);
          return;
        }
        req.log.error({ err: e }, `execution of plan ${planId} failed`);
        failPlan(deps.db, planId, e instanceof Error ? e.message : String(e), deps.now());
      });
      const plan = getPlan(deps.db, planId, deps.now());
      // Queued behind another execution of the same action: nothing persisted yet.
      if (!plan?.execution) {
        return {
          planId,
          dryRun: deps.env.dryRun,
          status: "running" as const,
          steps: [],
          startedAt: deps.now().toISOString(),
          finishedAt: null,
        };
      }
      return plan.execution;
    },
  );
};
