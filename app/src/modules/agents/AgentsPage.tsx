import { useEffect, useMemo, useState } from "react";
import { Link, useOutletContext } from "react-router-dom";
import { getAgents, getPasswordPrompts, type Agent } from "../../core/agents-api";
import { agentConversationPath } from "../../core/agents-routes";
import type { Remote } from "../../core/remote";
import { useRemote } from "../../core/use-refresh";
import { Icon } from "../../shared/components/Icon";
import { Button } from "../../shared/components/ui/button";
import { cn } from "../../shared/lib/utils";
import { PasswordBanner } from "./PasswordBanner";
import { orderAgents, pruneRecentAgents, readRecentAgents } from "./recents";

const statuses = {
  idle: { label: "Idle", color: "text-muted-foreground" },
  working: { label: "Working", color: "text-primary" },
  blocked: { label: "Blocked", color: "text-warn" },
  done: { label: "Done", color: "text-ok" },
  unknown: { label: "Unknown", color: "text-muted-foreground" },
} satisfies Record<Agent["status"], { label: string; color: string }>;

function Availability({ remote, label }: { remote: Remote<unknown>; label: string }) {
  if (remote.phase === "available" || (remote.phase === "checking" && remote.snapshot)) return null;
  return (
    <p role="status" className="text-sm text-muted-foreground">
      {remote.phase === "checking"
        ? `Checking ${label}…`
        : `${label} unavailable.${remote.snapshot ? " Showing last loaded data." : ""}`}
    </p>
  );
}

function AgentRow({ agent }: { agent: Agent }) {
  const status = statuses[agent.status];
  const name = agent.name || agent.title || agent.pane_id;
  return (
    <li>
      <Link
        to={agentConversationPath(agent.pane_id)}
        className="block min-h-12 space-y-1 px-4 py-3 hover:bg-muted focus-visible:-outline-offset-2"
      >
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <span className="font-semibold wrap-anywhere">{name}</span>
          <span
            className={cn(
              "rounded-sm border border-border px-2 py-0.5 text-xs font-medium",
              status.color,
            )}
          >
            {status.label}
          </span>
        </div>
        <p className="text-xs text-muted-foreground wrap-anywhere">
          {agent.workspace || "Unnamed workspace"}
          {agent.tab && ` · ${agent.tab}`}
        </p>
        {agent.title && agent.title !== name && (
          <p className="text-sm text-muted-foreground wrap-anywhere">{agent.title}</p>
        )}
        {agent.preview && <p className="line-clamp-2 text-sm wrap-anywhere">{agent.preview}</p>}
      </Link>
    </li>
  );
}

export function AgentsPage({ refreshKey }: { refreshKey: number }) {
  const forgetKey = useOutletContext<() => void>();
  const [promptRevision, setPromptRevision] = useState(0);
  const [passwordNotice, setPasswordNotice] = useState("");
  const [dismissed, setDismissed] = useState<ReadonlyMap<string, string>>(() => new Map());
  const agents = useRemote(getAgents, refreshKey);
  const prompts = useRemote(getPasswordPrompts, refreshKey + promptRevision);
  const agentList = agents.snapshot?.value;
  const [recent, setRecent] = useState(readRecentAgents);
  useEffect(() => {
    if (agentList) setRecent(pruneRecentAgents(agentList));
  }, [agentList]);
  const ordered = useMemo(() => orderAgents(agentList ?? [], recent), [agentList, recent]);

  return (
    <div className="space-y-5">
      <h1 className="text-2xl font-semibold tracking-tight">Agents</h1>
      <div className="space-y-3" aria-label="Password prompts">
        <Availability remote={prompts} label="Password prompts" />
        {passwordNotice && (
          <p role="status" className="text-sm text-muted-foreground">
            {passwordNotice}
          </p>
        )}
        {prompts.phase !== "unavailable" &&
          prompts.snapshot?.value.map(
            (prompt) =>
              dismissed.get(prompt.pane_id) !== prompt.fingerprint && (
                <PasswordBanner
                  key={`${prompt.pane_id}/${prompt.fingerprint}`}
                  prompt={prompt}
                  onFinish={(outcome) => {
                    setDismissed((previous) =>
                      new Map(previous).set(prompt.pane_id, prompt.fingerprint),
                    );
                    setPasswordNotice(outcome === "sent" ? "Password sent." : "Prompt gone.");
                    setPromptRevision((value) => value + 1);
                  }}
                />
              ),
          )}
      </div>
      <Availability remote={agents} label="Agents" />
      {agentList &&
        (ordered.length ? (
          <ul className="panel divide-y divide-border">
            {ordered.map((agent) => (
              <AgentRow key={agent.pane_id} agent={agent} />
            ))}
          </ul>
        ) : (
          <p className="panel px-4 py-3 text-sm text-muted-foreground">No agents are running.</p>
        ))}
      <footer className="flex justify-end">
        <Button
          variant="ghost"
          className="text-destructive hover:bg-destructive/10 hover:text-destructive"
          onClick={forgetKey}
        >
          <Icon name="trash" className="text-xl" /> Forget key
        </Button>
      </footer>
    </div>
  );
}
