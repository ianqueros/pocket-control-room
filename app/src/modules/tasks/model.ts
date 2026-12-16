import type { DocView, Task, TaskStatus } from "./api";

export const statusLabels = {
  doing: "Doing",
  completed: "Completed",
  backlog: "Backlog",
} satisfies Record<TaskStatus, string>;

export function resultReady(task: Task) {
  return task.status === "doing" && task.result !== "";
}

export function taskListPath(status: TaskStatus) {
  return `/tasks?view=${status}`;
}

export function taskPath(slug: string, view?: DocView) {
  return `/tasks/${slug}${view === undefined ? "" : `?view=${view}`}`;
}
