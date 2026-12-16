import type { MessagesPage } from "../../core/agents-api";

export function mergeLatest(current: MessagesPage | null, latest: MessagesPage): MessagesPage {
  if (!current || current.session_id !== latest.session_id || !latest.next_before) return latest;
  const first = latest.messages[0]?.id;
  const overlap = current.messages.findIndex((message) => message.id === first);
  if (overlap < 0) return latest;
  // IDs identify an immutable ancestry. Keep only the older prefix behind the fresh branch.
  return {
    ...latest,
    messages: overlap
      ? [...current.messages.slice(0, overlap), ...latest.messages]
      : latest.messages,
    next_before: current.next_before,
  };
}

export function prependOlder(
  current: MessagesPage,
  older: MessagesPage,
  before: string,
): MessagesPage {
  if (current.session_id !== older.session_id || current.next_before !== before) return current;
  return {
    ...current,
    messages: [...older.messages, ...current.messages],
    next_before: older.next_before,
  };
}
