import { z } from "zod";
import { getApi, postApi } from "../../core/api";
import { incidentSchema, severitySchema } from "../alerts/api";

export const HISTORY_PAGE_SIZE = 100;

const checkIdSchema = z.string().min(1);
const ranAtSchema = z.iso.datetime({ offset: true });
const runStatusSchema = z.enum(["ok", "warn", "fail", "stale", "probe-problem"]);
const checkStatusSchema = z.enum([...runStatusSchema.options, "pending", "flapping"]);
const probeTypes = [
  "http",
  "tls",
  "tcp",
  "collector",
  "collector-rule",
  "worker",
  "canary",
] as const;

const checkSchema = z.object({
  id: checkIdSchema,
  name: z.string(),
  status: checkStatusSchema,
  pending_since: ranAtSchema.nullish(),
  type: z.enum([...probeTypes, "report"]).nullish(),
  summary: z.string().nullable(),
  last_run_at: ranAtSchema.nullable(),
  last_success_at: ranAtSchema.nullish(),
  last_error: z.string().nullish(),
  manifest_available: z.boolean().nullish(),
});

const groupSchema = z.object({
  name: z.string(),
  status: checkStatusSchema,
  checks: z.array(checkSchema),
});

const checksSchema = z.object({
  status: checkStatusSchema.nullable(),
  groups: z.array(groupSchema),
});

const definitionFields = {
  id: checkIdSchema,
  group: z.string(),
  name: z.string(),
  severity: severitySchema,
  drift_host: z.string().nullish(),
};

const probeDefinitionSchema = z.object({
  ...definitionFields,
  type: z.enum(probeTypes),
  target: z.string(),
  alternate_targets: z.array(z.string()).optional(),
  interval_seconds: z.number().positive(),
  timeout_seconds: z.number().positive(),
  failures_to_fail: z.number().int().positive(),
  failure_duration_seconds: z.number().int().positive().nullish(),
  expected_statuses: z.array(z.number().int()),
  expected_text: z.string().nullable(),
  expected_json: z.object({ path: z.array(z.string()), value: z.string() }).nullable(),
  expected_json_array: z.boolean().optional(),
});

const reportDefinitionSchema = z.object({
  ...definitionFields,
  type: z.literal("report"),
  report_host: z.string(),
  report_schedule: z.string(),
  report_grace_seconds: z.number().int().nonnegative(),
  report_max_age_seconds: z.number().int().positive().nullish(),
});

const definitionSchema = z.discriminatedUnion("type", [
  probeDefinitionSchema,
  reportDefinitionSchema,
]);

const runSchema = z.object({
  status: runStatusSchema,
  probe_status: runStatusSchema,
  summary: z.string().nullish(),
  evidence: z.record(z.string(), z.json()),
  duration_ms: z.number().int().nonnegative(),
  ran_at: ranAtSchema,
  started_at: ranAtSchema.nullish(),
});

const baselineCandidateSchema = z.object({
  revision: z.string().regex(/^[0-9a-f]{64}$/i),
  new_users: z.array(z.string()),
  new_keys: z.array(z.object({ user: z.string(), fingerprint: z.string() })),
});

const checkDetailSchema = z.object({
  definition: definitionSchema,
  status: checkStatusSchema,
  pending_since: ranAtSchema.nullish(),
  manifest_available: z.boolean().nullish(),
  history: z.array(runSchema),
  incidents: z.array(incidentSchema),
  baseline_candidate: baselineCandidateSchema.nullable(),
});

const baselineAcceptanceSchema = z.object({ accepted: z.literal(true) });
const groupImagesSchema = z.record(
  z.string(),
  z.union([z.string().startsWith("/api/group-images/"), z.url({ protocol: /^https$/ })]),
);

export type ChecksSnapshot = z.infer<typeof checksSchema>;
export type CheckStatus = z.infer<typeof checkStatusSchema>;
export type CheckGroup = z.infer<typeof groupSchema>;
export type CheckDefinition = z.infer<typeof definitionSchema>;
export type CheckRun = z.infer<typeof runSchema>;
export type BaselineCandidate = z.infer<typeof baselineCandidateSchema>;

export function checkPath(id: string) {
  return `/checks/${encodeURIComponent(id)}`;
}

export async function getChecks(signal: AbortSignal) {
  return checksSchema.parse(await (await getApi("/api/checks", signal)).json());
}

export async function getGroupImages(signal: AbortSignal) {
  const response = await getApi("/api/group-images", signal);
  return new Map(Object.entries(groupImagesSchema.parse(await response.json())));
}

export async function getCheck(id: string, signal: AbortSignal, before?: string) {
  const cursor = before === undefined ? "" : `&before=${encodeURIComponent(before)}`;
  const response = await getApi(
    `/api${checkPath(id)}?limit=${HISTORY_PAGE_SIZE + 1}${cursor}`,
    signal,
  );
  return checkDetailSchema.parse(await response.json());
}

export async function acceptBaseline(id: string, revision: string, signal: AbortSignal) {
  const response = await postApi(
    `/api${checkPath(id)}/baseline?revision=${encodeURIComponent(revision)}`,
    { "X-Pocket-Intent": "accept-baseline" },
    signal,
    200,
  );
  baselineAcceptanceSchema.parse(await response.json());
}
