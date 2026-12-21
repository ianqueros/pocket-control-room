import { useCallback, useEffect, useLayoutEffect, useReducer, useState } from "react";
import {
  BrowserRouter,
  Link,
  Navigate,
  Outlet,
  Route,
  Routes,
  useLocation,
  useOutletContext,
} from "react-router-dom";
import type { Remote } from "./core/remote";
import { usePullRefresh } from "./core/use-pull-refresh";
import { useRefresh, useRemote } from "./core/use-refresh";
import { AgentConversation } from "./modules/agents/AgentConversation";
import { AgentsAccess } from "./modules/agents/AgentsAccess";
import { AgentsPage } from "./modules/agents/AgentsPage";
import { AlertChannels } from "./modules/alerts/AlertChannels";
import { AccessPage, AuthGate } from "./modules/auth/Access";
import { getAlerts, type Alerts } from "./modules/alerts/api";
import { agentsRoute, conversationRoute } from "./modules/agents/agents-routes";
import { getChecks, getGroupImages } from "./modules/checks/api";
import { CheckPage } from "./modules/checks/CheckPage";
import { ChecksBoard } from "./modules/checks/ChecksBoard";
import { OpenIncidents } from "./modules/checks/Incidents";
import { StatusHero } from "./modules/checks/StatusHero";
import { getHealth, initialHealth, refreshHealth, type HealthState } from "./modules/status/health";
import { SystemStatus } from "./modules/status/SystemStatus";
import { SubscriptionUsage } from "./modules/subscriptions/SubscriptionUsage";
import { getTasks, statusSchema, type TaskList } from "./modules/tasks/api";
import { taskListPath } from "./modules/tasks/model";
import { ReadyTasks, TasksPage } from "./modules/tasks/TaskLists";
import { TaskPage } from "./modules/tasks/TaskPage";
import { AppHeader } from "./shared/components/AppHeader";
import { buttonVariants } from "./shared/components/ui/button";

function NotFound() {
  return <h1 className="text-2xl font-semibold">Page not found.</h1>;
}

type ShellContext = {
  health: HealthState;
  tasks: Remote<TaskList>;
  alerts: Remote<Alerts>;
  onTestFinished: () => void;
  refreshKey: number;
};

function useShell() {
  return useOutletContext<ShellContext>();
}

function Home() {
  const { health, tasks, alerts, onTestFinished, refreshKey } = useShell();
  const { search, hash } = useLocation();
  const checks = useRemote(getChecks, refreshKey);
  const groupImages = useRemote(getGroupImages, refreshKey);
  const view = new URLSearchParams(search).get("view");
  if (view !== null) {
    const status = statusSchema.safeParse(view);
    return status.success ? (
      <Navigate to={`${taskListPath(status.data)}${hash}`} replace />
    ) : (
      <NotFound />
    );
  }
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-2xl font-semibold tracking-tight">Control room</h1>
        <Link to="/access" className={buttonVariants({ variant: "ghost" })}>
          Access
        </Link>
      </div>
      <StatusHero remote={checks} />
      <OpenIncidents remote={alerts} />
      <ChecksBoard remote={checks} images={groupImages.snapshot?.value} />
      <SubscriptionUsage refreshKey={refreshKey} />
      <SystemStatus health={health} tasks={tasks} />
      <AlertChannels remote={alerts} onTestFinished={onTestFinished} />
      <ReadyTasks remote={tasks} />
    </div>
  );
}

function TaskIndex() {
  const { tasks } = useShell();
  const { search } = useLocation();
  const status = statusSchema.safeParse(new URLSearchParams(search).get("view") ?? "doing");
  return status.success ? <TasksPage status={status.data} remote={tasks} /> : <NotFound />;
}

function CheckRoute() {
  return <CheckPage refreshKey={useShell().refreshKey} />;
}

function TaskRoute() {
  return <TaskPage refreshKey={useShell().refreshKey} />;
}

function AgentsRoute() {
  return <AgentsPage refreshKey={useShell().refreshKey} />;
}

function ConversationRoute() {
  return <AgentConversation refreshKey={useShell().refreshKey} />;
}

function AppShell() {
  const { pathname, search, hash } = useLocation();
  const [refreshKey, setRefreshKey] = useState(0);
  const [alertRevision, setAlertRevision] = useState(0);
  const refresh = useCallback(() => setRefreshKey((key) => key + 1), []);
  const pullGesture = usePullRefresh(refresh);
  const [health, dispatchHealth] = useReducer(refreshHealth, null, initialHealth);
  useRefresh(getHealth, dispatchHealth, refreshKey);
  const tasks = useRemote(getTasks, refreshKey);
  const alerts = useRemote(getAlerts, refreshKey + alertRevision);
  const incidentCount = alerts.snapshot?.value.incidents.length ?? 0;

  useEffect(() => {
    document.title = incidentCount > 0 ? `(${incidentCount}) Pocket` : "Pocket";
    if (incidentCount > 0) {
      void navigator.setAppBadge?.(incidentCount).catch(() => {});
    } else {
      void navigator.clearAppBadge?.().catch(() => {});
    }
  }, [incidentCount]);

  useLayoutEffect(() => {
    if (!hash) window.scrollTo(0, 0);
  }, [pathname, search, hash]);

  return (
    <>
      <a className="skip-link" href="#main-content">
        Skip to content
      </a>
      <AppHeader agentsPath={agentsRoute} />
      {pullGesture && (
        <p role="status" className="pull-refresh panel px-4 py-2 text-sm font-medium text-primary">
          {pullGesture === "release" ? "Release to refresh" : "Pull to refresh"}
        </p>
      )}
      <main id="main-content" tabIndex={-1} className="page-width page-main">
        <Outlet
          context={
            {
              health,
              tasks,
              alerts,
              refreshKey,
              onTestFinished: () => setAlertRevision((value) => value + 1),
            } satisfies ShellContext
          }
        />
      </main>
    </>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <AuthGate>
        {(session, update) => (
          <Routes>
            <Route element={<AppShell />}>
              <Route path="/" element={<Home />} />
              <Route path="/access" element={<AccessPage session={session} update={update} />} />
              <Route path="/checks/:id" element={<CheckRoute />} />
              <Route path="/tasks" element={<TaskIndex />} />
              <Route path="/tasks/:slug" element={<TaskRoute />} />
              <Route element={<AgentsAccess />}>
                <Route path={agentsRoute} element={<AgentsRoute />} />
                <Route path={conversationRoute} element={<ConversationRoute />} />
              </Route>
              <Route path="*" element={<NotFound />} />
            </Route>
          </Routes>
        )}
      </AuthGate>
    </BrowserRouter>
  );
}
