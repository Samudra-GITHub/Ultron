import { z } from "zod";
import { LIMITS } from "./config";

const text = (max: number) => z.string().trim().min(1, "Must not be empty").max(max);

export const chatRequestSchema = z.object({
  message: text(LIMITS.messageChars),
  history: z
    .array(z.object({ role: z.enum(["user", "model"]), text: text(LIMITS.messageChars) }))
    .max(LIMITS.historyMessages)
    .default([]),
});

export const speechRequestSchema = z.object({ text: text(LIMITS.speechChars) });

export type ChatRequest = z.infer<typeof chatRequestSchema>;

/** Parse a request body as JSON then validate against a schema. */
export async function parseBody<T>(
  req: Request,
  schema: z.ZodType<T>,
): Promise<{ ok: true; data: T } | { ok: false; message: string }> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return { ok: false, message: "Request body must be valid JSON." };
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0];
    const path = issue?.path.join(".") || "body";
    return { ok: false, message: `Invalid ${path}: ${issue?.message ?? "invalid value"}` };
  }
  return { ok: true, data: result.data };
}
