import { z } from "zod";
import { getApi } from "../../core/api";

const timestamp = z.number().int().positive().max(8.64e15);
const report = z.object({
  provider: z.enum(["anthropic", "openai-codex"]),
  plan: z.string().nullable(),
  fetchedAt: timestamp,
  savedResets: z.number().int().nonnegative().nullable(),
  windows: z
    .array(
      z.object({
        id: z.enum(["5h", "7d"]),
        usedPercent: z.number().min(0).max(100),
        resetsAt: timestamp.nullable(),
      }),
    )
    .min(1)
    .max(2),
});
const snapshot = z.object({ reports: z.array(report) });

export type UsageReport = z.infer<typeof report>;

export async function getSubscriptionUsage(signal: AbortSignal) {
  const response = await getApi("/api/subscription-usage", signal, 204);
  return response.status === 204 ? null : snapshot.parse(await response.json());
}
