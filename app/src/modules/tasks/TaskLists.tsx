import { useId } from "react";
import { Link } from "react-router-dom";
import type { Remote } from "../../core/remote";
import { DateTime } from "../../shared/components/DateTime";
import { buttonVariants } from "../../shared/components/ui/button";
import { cn } from "../../shared/lib/utils";
import { statusSchema, type SkippedFile, type Task, type TaskList, type TaskStatus } from "./api";
import { resultReady, statusLabels, taskListPath, taskPath } from "./model";
import { TaskAvailability } from "./TaskAvailability";

const itemClass = "flex min-h-14 flex-col justify-center gap-1 px-4 py-3";

export function TaskBadge({ children, ready }: { children: string; ready?: boolean }) {
  return (
    <span
      className={cn(
        "rounded-sm border px-2 py-0.5 text-xs font-medium",
        ready ? "border-secondary/50 text-secondary" : "border-border text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}

function TaskRow({ task }: { task: Task }) {
  const id = useId();
  const titleId = `${id}-title`;
  const metadataId = `${id}-metadata`;
  const content = (
    <>
      <span id={titleId} className="font-semibold wrap-anywhere">
        {task.title}
      </span>
      <span
        id={metadataId}
        className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
      >
        <TaskBadge>{statusLabels[task.status]}</TaskBadge>
        {resultReady(task) && <TaskBadge ready>Result ready</TaskBadge>}
        <span>
          Modified <DateTime value={task.modified_at} />
        </span>
      </span>
    </>
  );
  return (
    <li>
      {task.duplicate ? (
        <div className={itemClass}>
          {content}
          <span className="text-sm text-warning">Task exists in more than one folder</span>
        </div>
      ) : (
        <Link
          className={cn(itemClass, "hover:bg-muted focus-visible:-outline-offset-2")}
          to={taskPath(task.slug)}
          aria-labelledby={titleId}
          aria-describedby={metadataId}
        >
          {content}
        </Link>
      )}
    </li>
  );
}

function TaskRows({ tasks, empty }: { tasks: Task[]; empty: string }) {
  if (tasks.length === 0)
    return <p className="panel px-4 py-3 text-sm text-muted-foreground">{empty}</p>;
  return (
    <ul className="panel divide-y divide-border">
      {tasks.map((task) => (
        <TaskRow key={`${task.status}/${task.slug}`} task={task} />
      ))}
    </ul>
  );
}

function SkippedFiles({ status, skipped }: { status: TaskStatus; skipped: SkippedFile[] }) {
  if (skipped.length === 0) return null;
  return (
    <section aria-labelledby="skipped-files" className="panel space-y-2 px-4 py-3">
      <h2 id="skipped-files" className="font-semibold text-warning">
        Skipped files
      </h2>
      <p className="text-sm text-muted-foreground">
        Task files in <code>tasks/{status}/</code> must be regular files with lowercase kebab-case
        names.
      </p>
      <ul className="list-disc space-y-1 ps-5 text-sm wrap-anywhere">
        {skipped.map(({ name, reason }) => (
          <li key={name}>
            <code>{name}</code>: {reason}
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ReadyTasks({ remote }: { remote: Remote<TaskList> }) {
  return (
    <section aria-labelledby="ready-tasks" className="space-y-3">
      <h2 id="ready-tasks" className="section-title text-lg font-semibold">
        Ready tasks
      </h2>
      <TaskAvailability remote={remote} />
      {remote.snapshot && (
        <TaskRows
          tasks={remote.snapshot.value.tasks.filter(resultReady)}
          empty="No results ready."
        />
      )}
    </section>
  );
}

export function TasksPage({ status, remote }: { status: TaskStatus; remote: Remote<TaskList> }) {
  const snapshot = remote.snapshot?.value;
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold tracking-tight">Tasks</h1>
      <nav aria-label="Task status" className="flex flex-wrap gap-2">
        {statusSchema.options.map((item) => (
          <Link
            key={item}
            to={taskListPath(item)}
            aria-current={status === item ? "page" : undefined}
            className={cn(
              buttonVariants(),
              "aria-[current=page]:border-primary aria-[current=page]:bg-muted aria-[current=page]:text-primary",
            )}
          >
            {statusLabels[item]}
          </Link>
        ))}
      </nav>
      <TaskAvailability remote={remote} />
      {snapshot && (
        <TaskRows
          tasks={snapshot.tasks.filter((task) => task.status === status)}
          empty="No tasks in this view."
        />
      )}
      {snapshot?.skipped[status] && (
        <SkippedFiles skipped={snapshot.skipped[status]} status={status} />
      )}
    </div>
  );
}
