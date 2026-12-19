import { z } from "zod";

// Settings kept in localStorage. Stored text is only trusted after it passes the schema; invalid data is deleted.
export function loadSetting<S extends z.ZodType>(key: string, schema: S): z.output<S> | null {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return null;
    const parsed = z
      .string()
      .transform((text, ctx) => {
        try {
          return JSON.parse(text);
        } catch {
          ctx.addIssue({ code: "custom", message: "not JSON" });
          return z.NEVER;
        }
      })
      .pipe(schema)
      .safeParse(raw);
    if (parsed.success) return parsed.data;
    localStorage.removeItem(key);
  } catch {
    // storage unavailable (private mode): behave as if nothing was saved
  }
  return null;
}

// `null` removes the entry.
export function saveSetting(key: string, value: unknown): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore
  }
}
