import { z } from "zod";
import { getApi } from "../../core/api";

export const statusSchema = z.enum(["doing", "completed", "backlog"]);
export const docViewSchema = z.enum(["brief", "result"]);
export const slugSchema = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/);

export type TaskStatus = z.infer<typeof statusSchema>;
export type DocView = z.infer<typeof docViewSchema>;

const taskSchema = z.object({
  slug: slugSchema,
  status: statusSchema,
  title: z.string(),
  brief: z.string(),
  result: z.string(),
  modified_at: z.iso.datetime({ offset: true }),
  duplicate: z.boolean(),
});

const skippedFileSchema = z.object({ name: z.string(), reason: z.string() });
const taskListSchema = z.object({
  tasks: z.array(taskSchema),
  skipped: z.partialRecord(statusSchema, z.array(skippedFileSchema)),
});
const taskDocumentSchema = z.object({
  task: taskSchema,
  view: docViewSchema,
  path: z.string(),
  html: z.string(),
});

export type Task = z.infer<typeof taskSchema>;
export type TaskList = z.infer<typeof taskListSchema>;
export type SkippedFile = z.infer<typeof skippedFileSchema>;

export async function getTasks(signal: AbortSignal) {
  return taskListSchema.parse(await (await getApi("/api/tasks", signal)).json());
}

export async function getTaskDocument(slug: string, view: DocView | null, signal: AbortSignal) {
  const query = view === null ? "" : `?view=${view}`;
  return taskDocumentSchema.parse(
    await (await getApi(`/api/tasks/${slug}${query}`, signal)).json(),
  );
}
