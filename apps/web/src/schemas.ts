import { z } from "zod";
import { ApiError } from "@overwatch/protocol";

// Additive fields the hub is rolling out. Declared as optional supersets of the protocol schemas so an older or a
// newer hub both parse; once a field lands in @overwatch/protocol the extension is a harmless no-op.
export const ApiErrorX = ApiError.extend({ code: z.string().nullish() });
