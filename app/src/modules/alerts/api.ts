import { z } from "zod";
import { getApi, postApi } from "../../core/api";

const timestamp = z.iso.datetime({ offset: true });
const channel = z.enum(["telegram", "email"]);
export const severitySchema = z.enum(["low", "medium", "high"]);
const problem = z.object({
  status: z.enum(["warn", "fail", "stale"]),
  summary: z.string(),
  evidence: z.record(z.string(), z.json()),
});

export const incidentSchema = z.object({
  id: z.number().int().positive(),
  check_id: z.string(),
  check_name: z.string(),
  event_key: z.string().nullable(),
  severity: severitySchema,
  opened_at: timestamp,
  closed_at: timestamp.nullable(),
  first_problem: problem,
  last_problem: problem,
  quiet_suppressed: z.boolean(),
});

const channelState = z.object({
  channel,
  last_sent_at: timestamp.nullable(),
  last_grouped_at: timestamp.nullable(),
  last_error_at: timestamp.nullable(),
  last_error: z.string().nullable(),
});

const alertsSchema = z.object({
  incidents: z.array(incidentSchema),
  channels: z.array(channelState),
});
const testRequest = z.object({ event_id: z.uuid() });
const testResults = z.array(
  z.object({
    channel,
    sent_at: timestamp.nullable(),
    last_error: z.string().nullable(),
  }),
);

export type Incident = z.infer<typeof incidentSchema>;
export type Alerts = z.infer<typeof alertsSchema>;
export type AlertTestResults = z.infer<typeof testResults>;
export const channelName = { telegram: "Telegram", email: "Email" } as const;

export async function getAlerts(signal: AbortSignal) {
  return alertsSchema.parse(await (await getApi("/api/alerts", signal)).json());
}

export async function sendTestAlert(signal: AbortSignal) {
  const path = "/api/alerts/test";
  const accepted = await postApi(path, { "X-Pocket-Intent": "test-alert" }, signal, 202);
  const { event_id } = testRequest.parse(await accepted.json());
  for (let attempt = 0; ; attempt += 1) {
    const response = await getApi(`${path}/${event_id}`, signal);
    const results = testResults.parse(await response.json());
    if (results.every((result) => result.sent_at || result.last_error) || attempt === 24) {
      return results;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    window.setTimeout(resolve, 400);
    await promise;
  }
}
