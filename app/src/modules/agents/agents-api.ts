import { z } from "zod";
import { ApiError, requestApi } from "../../core/api";
import { agentsKey } from "./agents-key";

const path = "/api/agents";
const id = z.string().min(1);
export const paneIdSchema = id.refine(
  (pane) => pane !== "." && pane !== ".." && !pane.includes("/"),
);
const fingerprint = z.string().regex(/^[0-9a-f]{64}$/);
const paneSchema = z.object({
  pane_id: paneIdSchema,
  workspace_id: id,
  workspace: z.string(),
  tab_id: id,
  tab: z.string(),
  name: z.string(),
});
const statusSchema = z.enum(["idle", "working", "blocked", "done", "unknown"]);
const agentSchema = paneSchema.extend({
  title: z.string(),
  status: statusSchema,
  cwd: z.string(),
  session_id: z.string(),
  preview: z.string(),
  password_prompt: z.boolean(),
  draft_check: z.boolean(),
});
const passwordPromptSchema = paneSchema.extend({
  prompt: z.string(),
  fingerprint,
});
const agentMessageSchema = z.object({
  id,
  role: z.enum(["user", "assistant"]),
  timestamp: z.string(),
  text: z.string(),
});
const messagesPageSchema = z.object({
  session_id: id,
  workspace: z.string(),
  name: z.string(),
  status: statusSchema,
  draft_check: z.boolean(),
  messages: z.array(agentMessageSchema),
  next_before: id.optional(),
});
const agentsSchema = z.object({ agents: z.array(agentSchema) });
const passwordPromptsSchema = z.object({ prompts: z.array(passwordPromptSchema) });
const uploadSchema = z.object({ upload_id: z.string().regex(/^[0-9a-f]{32}$/) });
const promptConflictSchema = z.discriminatedUnion("code", [
  z.object({ error: z.string(), code: z.literal("session_changed") }),
  z.object({ error: z.string(), code: z.literal("agent_blocked") }),
  z.object({
    error: z.string(),
    code: z.enum(["draft_present", "draft_changed"]),
    draft: z.string(),
    draft_sha256: fingerprint,
  }),
]);
const passwordConflictSchema = z.object({
  error: z.string(),
  code: z.literal("password_prompt_changed"),
});

export type Agent = z.infer<typeof agentSchema>;
export type AgentMessage = z.infer<typeof agentMessageSchema>;
export type MessagesPage = z.infer<typeof messagesPageSchema>;
export type PasswordPrompt = z.infer<typeof passwordPromptSchema>;
export type DraftAction =
  | { draft_action: "append" }
  | { draft_action: "overwrite"; draft_sha256: string };
export type PromptRequest = {
  text: string;
  upload_ids: string[];
  session_id: string;
} & Partial<DraftAction>;
/** The pane's composer holds an unsent draft; nothing was sent. */
export type DraftConflict = {
  code: "draft_present" | "draft_changed";
  draft: string;
  draft_sha256: string;
};
export type PromptResult = "sent" | "session_changed" | "agent_blocked" | DraftConflict;

function paneSegment(pane: string) {
  if (!paneIdSchema.safeParse(pane).success) throw new Error("Invalid Agents pane");
  return encodeURIComponent(pane);
}

type AgentsPost = {
  body: BodyInit;
  contentType: string;
  intent: string;
  status: 201 | 204;
  alternateStatus?: 409;
};

async function requestAgentsApi(url: string, signal: AbortSignal, post?: AgentsPost) {
  const key = agentsKey.read();
  if (key === null) throw new ApiError(401);
  const revision = agentsKey.revision;
  const headers: Record<string, string> = { Authorization: `Bearer ${key}` };
  if (post) {
    headers["Content-Type"] = post.contentType;
    headers["X-Pocket-Intent"] = post.intent;
  }
  try {
    return await requestApi(
      url,
      { headers, signal, method: post ? "POST" : undefined, body: post?.body },
      post?.status ?? 200,
      post?.alternateStatus,
    );
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.status === 401) agentsKey.reject(key, revision);
      throw error;
    }
    // Fetch errors (including invalid header values) must not expose the key.
    throw new Error("Agents API request failed");
  }
}

async function readJson<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  try {
    return schema.parse(await response.json());
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) {
      throw new Error("Invalid agents API response");
    }
    throw error;
  }
}

export async function getAgents(signal: AbortSignal): Promise<Agent[]> {
  const { agents } = await readJson(await requestAgentsApi(path, signal), agentsSchema);
  return agents;
}

export async function getPasswordPrompts(signal: AbortSignal): Promise<PasswordPrompt[]> {
  const response = await requestAgentsApi(`${path}/password-prompts`, signal);
  const { prompts } = await readJson(response, passwordPromptsSchema);
  return prompts;
}

export async function getAgentMessages(
  pane: string,
  signal: AbortSignal,
  before?: string,
): Promise<MessagesPage> {
  const cursor = before === undefined ? "" : `?before=${encodeURIComponent(before)}`;
  const response = await requestAgentsApi(`${path}/${paneSegment(pane)}/messages${cursor}`, signal);
  return readJson(response, messagesPageSchema);
}

export async function uploadAgentImage(file: File, signal: AbortSignal): Promise<string> {
  const response = await requestAgentsApi(`${path}/uploads`, signal, {
    body: file,
    contentType: file.type,
    intent: "upload-image",
    status: 201,
  });
  const { upload_id } = await readJson(response, uploadSchema);
  return upload_id;
}

async function sendMutation<Conflict>(
  url: string,
  intent: string,
  input: object,
  signal: AbortSignal,
  conflict: z.ZodType<Conflict>,
): Promise<"sent" | Conflict> {
  const response = await requestAgentsApi(url, signal, {
    body: JSON.stringify(input),
    contentType: "application/json",
    intent,
    status: 204,
    alternateStatus: 409,
  });
  if (response.status === 204) return "sent";
  return readJson(response, conflict);
}

export async function sendAgentPrompt(
  pane: string,
  input: PromptRequest,
  signal: AbortSignal,
): Promise<PromptResult> {
  const result = await sendMutation(
    `${path}/${paneSegment(pane)}/prompt`,
    "send-prompt",
    input,
    signal,
    promptConflictSchema,
  );
  if (result === "sent") return result;
  if (result.code === "draft_present" || result.code === "draft_changed") {
    return { code: result.code, draft: result.draft, draft_sha256: result.draft_sha256 };
  }
  return result.code;
}

export async function sendAgentPassword(
  pane: string,
  input: { secret: string; fingerprint: string },
  signal: AbortSignal,
): Promise<"sent" | "password_prompt_changed"> {
  const result = await sendMutation(
    `${path}/panes/${paneSegment(pane)}/password`,
    "send-password",
    input,
    signal,
    passwordConflictSchema,
  );
  return result === "sent" ? result : result.code;
}
