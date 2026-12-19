import { eq } from "drizzle-orm";
import { PluginId, SkillName, SkillState, SkillsSample } from "@overwatch/protocol";
import { z } from "zod";
import { hosts } from "../db/schema.ts";
import { readSection } from "../integrations/daemons/hosts.ts";
import { defineAction, PlanError } from "./types.ts";

const Input = z.discriminatedUnion("target", [
  z.object({ target: z.literal("skill"), host: z.string().min(1), skill: SkillName, state: SkillState }),
  z.object({ target: z.literal("plugin"), host: z.string().min(1), plugin: PluginId, enabled: z.boolean() }),
]);

const LABEL: Record<z.infer<typeof SkillState>, string> = {
  on: "on",
  "name-only": "name only",
  "user-invocable-only": "user-only",
  off: "off",
};

// Owner decision 2026-12-14: the daemon edits Claude Code's skillOverrides / enabledPlugins on the host.
export const skillSetState = defineAction({
  id: "skills.set-state",
  name: "Skill state",
  description: "Turn a Claude Code skill on, name-only, user-only or off, or a plugin on or off, on one host.",
  integration: "daemons",
  input: Input,
  unavailable: (ctx) =>
    ctx.db
      .select({ id: hosts.id })
      .from(hosts)
      .all()
      .some(({ id }) => {
        const sec = readSection(ctx.db, id, "skills", SkillsSample);
        return sec?.ok === true && sec.skills.some((k) => k.state !== undefined || k.pluginEnabled !== undefined);
      })
      ? null
      : "No host reports Claude Code skill states yet (needs overwatchd 0.1.1 or later).",
  async plan(input, ctx) {
    const host = ctx.db.select().from(hosts).where(eq(hosts.id, input.host)).get();
    if (!host) throw new PlanError("host not found", 404);
    const section = readSection(ctx.db, host.id, "skills", SkillsSample);
    const skills = section?.ok ? section.skills : [];
    const old = `${host.name}'s daemon does not report skill states yet; update it to 0.1.1 or later`;
    const warnings: string[] = [];
    if (input.target === "skill") {
      const found = skills.filter((s) => s.scope === "claude" && s.name === input.skill);
      if (found.length === 0) throw new PlanError(`${input.skill} is not a Claude Code skill on ${host.name}`, 404);
      const current = found[0]?.state;
      if (current === undefined) throw new PlanError(old, 409);
      if (current === input.state) warnings.push(`${input.skill} is already ${LABEL[current]}.`);
      const title = `Set skill ${input.skill} to ${LABEL[input.state]} on ${host.name}`;
      return {
        title,
        confirm: input.skill,
        reclaim: null,
        warnings,
        steps: [
          {
            id: "skill-settings",
            description: `${title} (skillOverrides in ~/.claude/settings.json; was ${LABEL[current]})`,
            request: {
              kind: "executor",
              hostId: host.id,
              spec: { kind: "skill-settings", overrides: { [input.skill]: input.state }, plugins: {} },
            },
          },
        ],
      };
    }
    const found = skills.filter((s) => s.plugin === input.plugin);
    if (found.length === 0) throw new PlanError(`${input.plugin} is not an installed plugin on ${host.name}`, 404);
    const current = found[0]?.pluginEnabled;
    if (current === undefined) throw new PlanError(old, 409);
    if (current === input.enabled) warnings.push(`${input.plugin} is already ${current ? "enabled" : "disabled"}.`);
    const title = `${input.enabled ? "Enable" : "Disable"} plugin ${input.plugin} (${found.length} skills) on ${host.name}`;
    return {
      title,
      confirm: input.plugin,
      reclaim: null,
      warnings,
      steps: [
        {
          id: "skill-settings",
          description: `${title} (enabledPlugins in ~/.claude/settings.json)`,
          request: {
            kind: "executor",
            hostId: host.id,
            spec: { kind: "skill-settings", overrides: {}, plugins: { [input.plugin]: input.enabled } },
          },
        },
      ],
    };
  },
});
