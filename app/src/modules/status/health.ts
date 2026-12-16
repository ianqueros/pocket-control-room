import { z } from "zod";
import { ApiError, getApi } from "../../core/api";
import { initialRemote, refreshRemote, type Refresh, type Remote } from "../../core/remote";

const healthSchema = z.object({
  server: z.literal("available"),
  database: z.enum(["available", "unavailable"]),
});

export type Health = z.infer<typeof healthSchema>;

export async function readHealth(response: Response): Promise<Health> {
  const health = healthSchema.parse(await response.json());
  if (response.status !== (health.database === "available" ? 200 : 503)) {
    throw new ApiError(response.status);
  }
  return health;
}

export async function getHealth(signal: AbortSignal) {
  return readHealth(await getApi("/api/health", signal, 503));
}

export type HealthState = { probe: Remote<Health>; databaseLastGoodAt: number | null };

export function initialHealth(): HealthState {
  return { probe: initialRemote(), databaseLastGoodAt: null };
}

export function refreshHealth(previous: HealthState, refresh: Refresh<Health>): HealthState {
  let databaseLastGoodAt = previous.databaseLastGoodAt;
  if (refresh.type === "received" && refresh.value.database === "available") {
    databaseLastGoodAt = refresh.at;
  } else if (refresh.type === "rejected") {
    databaseLastGoodAt = null;
  }
  return { probe: refreshRemote(previous.probe, refresh), databaseLastGoodAt };
}
