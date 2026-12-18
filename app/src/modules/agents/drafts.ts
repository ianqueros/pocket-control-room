import type { DraftConflict } from "./agents-api";

export type ImageDraft = { key: number; file: File } & (
  | { phase: "uploading" | "failed" }
  | { phase: "ready"; uploadId: string }
);

export type PromptOutcome = "sent" | "session_changed" | "agent_blocked" | "failed" | "cancelled";

type SessionConflict = { session: string; details: DraftConflict };

type Draft = {
  text: string;
  images: readonly ImageDraft[];
  sending: boolean;
  outcome: PromptOutcome | null;
  /** The pane's own unsent draft, waiting for Overwrite, Append, or Cancel. */
  conflict: SessionConflict | null;
  revision: number;
};

type Action =
  | { type: "text"; text: string }
  | { type: "add"; image: ImageDraft }
  | { type: "remove"; key: number }
  | { type: "upload-started"; key: number }
  | { type: "upload-finished"; key: number; uploadId?: string }
  | { type: "send-started" }
  | { type: "send-finished"; outcome: Exclude<PromptOutcome, "cancelled"> }
  | { type: "draft-conflict"; conflict: SessionConflict }
  | { type: "session-observed"; session: string }
  | { type: "draft-cancel" };

const emptyDraft: Draft = {
  text: "",
  images: [],
  sending: false,
  outcome: null,
  conflict: null,
  revision: 0,
};

function reduce(draft: Draft, action: Action): Draft {
  switch (action.type) {
    case "text":
      return { ...draft, text: action.text };
    case "add":
      return { ...draft, images: [...draft.images, action.image] };
    case "remove":
      return { ...draft, images: draft.images.filter((image) => image.key !== action.key) };
    case "upload-started":
    case "upload-finished": {
      const index = draft.images.findIndex((image) => image.key === action.key);
      if (index < 0) return draft;
      const image = draft.images[index]!;
      let updated: ImageDraft;
      if (action.type === "upload-started")
        updated = { key: image.key, file: image.file, phase: "uploading" };
      else if (action.uploadId)
        updated = { key: image.key, file: image.file, phase: "ready", uploadId: action.uploadId };
      else updated = { key: image.key, file: image.file, phase: "failed" };
      const images = draft.images.slice();
      images[index] = updated;
      return { ...draft, images };
    }
    case "send-started":
      return { ...draft, sending: true, outcome: null, conflict: null };
    case "draft-conflict":
      // Nothing was sent: the Pocket draft stays as it is until a send succeeds.
      return { ...draft, sending: false, outcome: null, conflict: action.conflict };
    case "session-observed":
      if (!draft.conflict || draft.conflict.session === action.session) return draft;
      return { ...draft, conflict: null, outcome: "session_changed" };
    case "draft-cancel":
      return { ...draft, conflict: null, outcome: "cancelled" };
    case "send-finished":
      if (action.outcome === "sent") {
        return { ...emptyDraft, outcome: "sent", revision: draft.revision + 1 };
      }
      return {
        ...draft,
        sending: false,
        outcome: action.outcome,
        revision: draft.revision + (action.outcome === "session_changed" ? 1 : 0),
      };
  }
}

export function createDraftStore() {
  const panes = new Map<string, Draft>();
  const listeners = new Set<() => void>();
  const get = (pane: string) => panes.get(pane) ?? emptyDraft;
  return {
    get,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispatch(pane: string, action: Action) {
      const previous = get(pane);
      const next = reduce(previous, action);
      if (next === previous) return;
      panes.set(pane, next);
      for (const listener of listeners) listener();
    },
  };
}

export const drafts = createDraftStore();
export type { Draft };
