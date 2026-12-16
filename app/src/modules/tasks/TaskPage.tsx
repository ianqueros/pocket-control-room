import { useCallback } from "react";
import { Link, useLocation, useParams } from "react-router-dom";
import { useRemote } from "../../core/use-refresh";
import { buttonVariants } from "../../shared/components/ui/button";
import { cn } from "../../shared/lib/utils";
import { Markdown } from "../../shared/markdown/Markdown";
import { docViewSchema, getTaskDocument, slugSchema, type DocView } from "./api";
import { resultReady, statusLabels, taskListPath, taskPath } from "./model";
import { TaskAvailability } from "./TaskAvailability";
import { TaskBadge } from "./TaskLists";

const documentLabels = { result: "Result", brief: "Brief" } satisfies Record<DocView, string>;
const documentViews = ["result", "brief"] as const;

function LoadedTaskPage({
  slug,
  view,
  refreshKey,
}: {
  slug: string;
  view: DocView | null;
  refreshKey: number;
}) {
  const location = useLocation();
  const load = useCallback(
    (signal: AbortSignal) => getTaskDocument(slug, view, signal),
    [slug, view],
  );
  const remote = useRemote(load, refreshKey);
  const doc = remote.snapshot?.value;
  return (
    <div className="space-y-4">
      <TaskAvailability remote={remote} document />
      {doc && (
        <article aria-labelledby="task-title" className="min-w-0 space-y-4">
          <header className="space-y-3">
            <Link
              className={cn(buttonVariants({ variant: "ghost" }), "-ml-3 text-primary")}
              to={taskListPath(doc.task.status)}
            >
              Back to {statusLabels[doc.task.status]}
            </Link>
            <h1 id="task-title" className="text-2xl font-semibold tracking-tight wrap-anywhere">
              {doc.task.title}
            </h1>
            <p className="flex flex-wrap gap-2">
              <TaskBadge>{statusLabels[doc.task.status]}</TaskBadge>
              {resultReady(doc.task) && <TaskBadge ready>Result ready</TaskBadge>}
            </p>
            {doc.task.brief && doc.task.result && (
              <nav aria-label="Document" className="flex flex-wrap gap-2">
                {documentViews.map((item) => (
                  <Link
                    key={item}
                    to={taskPath(slug, item)}
                    aria-current={doc.view === item ? "page" : undefined}
                    className={cn(
                      buttonVariants(),
                      "aria-[current=page]:border-primary aria-[current=page]:bg-muted aria-[current=page]:text-primary",
                    )}
                  >
                    {documentLabels[item]}
                  </Link>
                ))}
              </nav>
            )}
            <p className="text-sm text-muted-foreground wrap-anywhere">
              <code>{doc.path}</code>
            </p>
          </header>
          {!doc.task.result && (
            <p className="panel px-4 py-3 text-sm text-muted-foreground">No result yet.</p>
          )}
          <Markdown html={doc.html} task={location} />
        </article>
      )}
    </div>
  );
}

export function TaskPage({ refreshKey }: { refreshKey: number }) {
  const { slug } = useParams();
  const { search } = useLocation();
  const view = new URLSearchParams(search).get("view");
  const parsedSlug = slugSchema.safeParse(slug);
  const parsedView = docViewSchema.nullable().safeParse(view);
  if (!parsedSlug.success || !parsedView.success) {
    return <h1 className="text-2xl font-semibold">Task or document not found.</h1>;
  }
  return (
    <LoadedTaskPage
      key={`${parsedSlug.data}/${parsedView.data ?? "default"}`}
      slug={parsedSlug.data}
      view={parsedView.data}
      refreshKey={refreshKey}
    />
  );
}
