import type { Agent } from "../../core/agents-api";

const storageKey = "pocket-agents-recent";

export function readRecentAgents() {
  const recent = new Map<string, number>();
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (stored && typeof stored === "object" && !Array.isArray(stored)) {
      for (const [pane, opened] of Object.entries(stored)) {
        if (typeof opened === "number" && Number.isFinite(opened) && opened > 0) {
          recent.set(pane, opened);
        }
      }
    }
  } catch {
    // Storage may be disabled or contain data from a broken session.
  }
  return recent;
}

function saveRecentAgents(recent: ReadonlyMap<string, number>) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(recent)));
  } catch {
    // The Agents list still works in its original order without storage.
  }
}

export function markAgentOpened(pane: string) {
  const recent = readRecentAgents();
  recent.set(pane, Date.now());
  saveRecentAgents(recent);
}

export function pruneRecentAgents(agents: readonly Agent[]) {
  const recent = readRecentAgents();
  if (!recent.size) return recent;
  const listed = new Set(agents.map((agent) => agent.pane_id));
  const size = recent.size;
  for (const pane of recent.keys()) {
    if (!listed.has(pane)) recent.delete(pane);
  }
  if (recent.size !== size) saveRecentAgents(recent);
  return recent;
}

export function orderAgents(agents: readonly Agent[], recent: ReadonlyMap<string, number>) {
  // Stable ties keep the former workspace-grouped order for panes never opened.
  const workspaces = new Map<string, Agent[]>();
  for (const agent of agents) {
    const group = workspaces.get(agent.workspace_id);
    if (group) group.push(agent);
    else workspaces.set(agent.workspace_id, [agent]);
  }
  return [...workspaces.values()]
    .flat()
    .sort((a, b) => (recent.get(b.pane_id) ?? 0) - (recent.get(a.pane_id) ?? 0));
}
