import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Link, useParams } from "react-router-dom";
import { ApiError } from "../../core/api";
import { useVisiblePoll } from "../../core/use-visible-poll";
import { Icon } from "../../shared/components/Icon";
import { Button, buttonVariants } from "../../shared/components/ui/button";
import { cn } from "../../shared/lib/utils";
import { Markdown } from "../../shared/markdown/Markdown";
import { renderMarkdownText } from "../../shared/markdown/markdown-blocks";
import { getAgentMessages, paneIdSchema, type AgentMessage, type MessagesPage } from "./agents-api";
import { agentsRoute } from "./agents-routes";
import { Composer } from "./Composer";
import { drafts } from "./drafts";
import { mergeLatest, prependOlder } from "./messages";
import { markAgentOpened } from "./recents";

function Message({ message }: { message: AgentMessage }) {
  const html = useMemo(() => renderMarkdownText(message.text), [message.text]);
  const user = message.role === "user";
  return (
    <li className={cn("panel min-w-0 rounded-md px-3 pt-2", user ? "ml-8 bg-muted" : "mr-8")}>
      <p className={cn("text-sm font-semibold", user ? "text-primary" : "text-muted-foreground")}>
        {user ? "You" : "Assistant"}
      </p>
      <Markdown html={html} />
    </li>
  );
}

function ConversationMessages({ page }: { page: MessagesPage }) {
  const list = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const previous = useRef<typeof page | null>(null);
  const height = useRef(0);
  const clientHeight = useRef(0);
  useLayoutEffect(() => {
    const area = list.current;
    if (!area) return;
    const old = previous.current;
    if (old?.session_id !== page.session_id) following.current = true;
    if (following.current) area.scrollTop = area.scrollHeight;
    else if (
      old?.messages.at(-1)?.id === page.messages.at(-1)?.id &&
      old?.messages[0]?.id !== page.messages[0]?.id
    ) {
      area.scrollTop += area.scrollHeight - height.current;
    }
    previous.current = page;
    height.current = area.scrollHeight;
  }, [page]);

  useLayoutEffect(() => {
    const area = list.current;
    if (!area) return;
    const resized = new ResizeObserver(() => {
      clientHeight.current = area.clientHeight;
      if (following.current) area.scrollTop = area.scrollHeight;
    });
    resized.observe(area);
    return () => resized.disconnect();
  }, []);

  const working = page.status === "working";
  return (
    <div
      ref={list}
      role="region"
      aria-label="Messages"
      tabIndex={0}
      className="relative h-0 min-h-32 grow overflow-y-auto overscroll-contain px-1"
      onScroll={(event) => {
        const area = event.currentTarget;
        // WebKit can fire scroll for a shrink (the composer grew) before ResizeObserver runs;
        // that is layout, not the reader leaving the latest messages.
        if (area.clientHeight !== clientHeight.current) return;
        following.current = area.scrollHeight - area.scrollTop - area.clientHeight < 40;
      }}
    >
      {!working && !page.messages.length ? (
        <p className="panel px-4 py-3 text-sm text-muted-foreground">No messages yet.</p>
      ) : (
        <ol className="space-y-3 py-1">
          {page.messages.map((message) => (
            <Message key={message.id} message={message} />
          ))}
          {working && (
            <li>
              <div
                role="status"
                aria-label="Agent is working"
                className="panel inline-flex items-center rounded-md px-3 py-3"
              >
                <span className="sr-only">Agent is working</span>
                <span aria-hidden="true" className="flex gap-1.5 text-muted-foreground">
                  <span className="size-1.5 rounded-full bg-current motion-safe:animate-bounce" />
                  <span className="size-1.5 rounded-full bg-current motion-safe:animate-bounce motion-safe:[animation-delay:120ms]" />
                  <span className="size-1.5 rounded-full bg-current motion-safe:animate-bounce motion-safe:[animation-delay:240ms]" />
                </span>
              </div>
            </li>
          )}
        </ol>
      )}
    </div>
  );
}

function LoadedConversation({ pane, refreshKey }: { pane: string; refreshKey: number }) {
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(pane));
  const [loaded, setLoaded] = useState<{ page: MessagesPage; revision: string } | null>(null);
  const [failure, setFailure] = useState("");
  const [olderFailure, setOlderFailure] = useState("");
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [retry, setRetry] = useState(0);
  const olderRequest = useRef<AbortController>(null);
  const revision = `${refreshKey}:${draft.revision}:${retry}`;
  const page = loaded?.page;
  const load = useCallback((signal: AbortSignal) => getAgentMessages(pane, signal), [pane]);
  const receive = useCallback(
    (latest: MessagesPage) => {
      setLoaded((current) => ({ page: mergeLatest(current?.page ?? null, latest), revision }));
      setFailure("");
    },
    [revision],
  );
  const fail = useCallback((error: unknown) => {
    if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
      setLoaded(null);
      setFailure("No conversation is available for this pane.");
    } else setFailure("Messages unavailable.");
  }, []);
  useVisiblePoll(load, receive, fail, 3_000);

  useEffect(() => markAgentOpened(pane), [pane]);

  useEffect(
    () => () => {
      olderRequest.current?.abort();
    },
    [],
  );

  async function loadOlder() {
    const before = page?.next_before;
    if (!before || olderRequest.current) return;
    const request = new AbortController();
    olderRequest.current = request;
    setLoadingOlder(true);
    setOlderFailure("");
    try {
      const older = await getAgentMessages(
        pane,
        AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]),
        before,
      );
      if (!request.signal.aborted) {
        setLoaded(
          (current) => current && { ...current, page: prependOlder(current.page, older, before) },
        );
      }
    } catch (error) {
      if (!request.signal.aborted) {
        if (error instanceof ApiError && error.status === 400) setRetry((value) => value + 1);
        setOlderFailure("Could not load older messages.");
      }
    } finally {
      olderRequest.current = null;
      if (!request.signal.aborted) setLoadingOlder(false);
    }
  }

  return (
    <div className="agent-conversation flex flex-1 flex-col gap-2">
      <header className="flex shrink-0 items-center justify-between gap-2">
        <div className="min-w-0">
          {page?.workspace && (
            <p className="truncate text-xs text-muted-foreground" title={page.workspace}>
              {page.workspace}
            </p>
          )}
          <h1 className="truncate text-lg leading-tight font-semibold" title={page?.name}>
            {page?.name || "Agent"}
          </h1>
        </div>
        <Link
          to={agentsRoute}
          aria-label="Back to Agents"
          className={cn(buttonVariants({ variant: "ghost" }), "shrink-0 text-primary")}
        >
          <Icon name="back" className="text-xl" />
        </Link>
      </header>
      {failure ? (
        <p role="status" className="text-sm text-warn">
          {failure}
          {page && " Showing last loaded messages."}
        </p>
      ) : (
        !page && (
          <p role="status" className="text-sm text-muted-foreground">
            Loading messages…
          </p>
        )
      )}
      {page?.next_before && (
        <Button className="self-start" disabled={loadingOlder} onClick={() => void loadOlder()}>
          {loadingOlder ? "Loading older messages…" : "Load older messages"}
        </Button>
      )}
      {olderFailure && (
        <p role="status" className="text-sm text-warn">
          {olderFailure}
        </p>
      )}
      {page && <ConversationMessages key={page.session_id} page={page} />}
      {!page && <div className="flex-1" />}
      <Composer
        pane={pane}
        session={!failure && loaded?.revision === revision ? page?.session_id : undefined}
        draft={draft}
        draftCheck={page?.draft_check ?? true}
      />
    </div>
  );
}

export function AgentConversation({ refreshKey }: { refreshKey: number }) {
  const { pane } = useParams();
  const parsed = paneIdSchema.safeParse(pane);
  if (!parsed.success) return <h1 className="text-2xl font-semibold">Agent pane not found.</h1>;
  return <LoadedConversation key={parsed.data} pane={parsed.data} refreshKey={refreshKey} />;
}
