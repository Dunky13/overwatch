import { buildInput, confirmationMatches, parseFormSchema, variantLabel } from "./actionForm.ts";

const power = {
  type: "object",
  properties: {
    vmid: { type: "integer", minimum: 100, maximum: 999 },
    op: { type: "string", enum: ["start", "shutdown"] },
  },
  required: ["vmid", "op"],
};
const ts = {
  oneOf: [
    {
      type: "object",
      properties: { op: { type: "string", const: "authorize" }, deviceId: { type: "string", pattern: "^[a-z0-9]+$" } },
      required: ["op", "deviceId"],
    },
    {
      type: "object",
      properties: {
        op: { type: "string", const: "set-tags" },
        deviceId: { type: "string" },
        tags: { type: "array", items: { pattern: "^tag:[a-z]+$" } },
      },
      required: ["op", "deviceId", "tags"],
    },
  ],
};

describe("action form", () => {
  it("builds typed input and validates numbers", () => {
    const [v] = parseFormSchema(power) ?? [];
    expect(v).toBeDefined();
    if (!v) return;
    expect(buildInput(v, { vmid: "101", op: "start" })).toEqual({ input: { vmid: 101, op: "start" }, errors: {} });
    expect(buildInput(v, { vmid: "5", op: "start" }).errors["vmid"]).toBe("At least 100");
    expect(buildInput(v, { vmid: "1.5", op: "" }).errors).toMatchObject({
      vmid: "Enter a whole number",
      op: "Required",
    });
  });
  it("supports oneOf variants with const discriminators and array fields", () => {
    const vs = parseFormSchema(ts) ?? [];
    expect(vs.map(variantLabel)).toEqual(["authorize", "set-tags"]);
    const tags = vs[1];
    if (!tags) throw new Error("variant");
    expect(buildInput(tags, { deviceId: "n1", tags: "tag:a, tag:b" }).input).toEqual({
      op: "set-tags",
      deviceId: "n1",
      tags: ["tag:a", "tag:b"],
    });
    expect(buildInput(tags, { deviceId: "n1", tags: "oops" }).errors["tags"]).toContain("not valid");
  });
  it("falls back to null for unsupported schemas", () => expect(parseFormSchema("nope")).toBeNull());
  it("requires the exact confirmation text", () => {
    expect(confirmationMatches("plex", "plex")).toBe(true);
    expect(confirmationMatches("plex ", "plex")).toBe(false);
    expect(confirmationMatches("PLEX", "plex")).toBe(false);
    expect(confirmationMatches("", "")).toBe(false);
  });
});
