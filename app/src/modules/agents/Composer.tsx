import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { Button } from "../../shared/components/ui/button";
import {
  sendAgentPrompt,
  uploadAgentImage,
  type DraftAction,
  type PromptResult,
} from "./agents-api";
import { drafts, type Draft, type ImageDraft, type PromptOutcome } from "./drafts";

const imageTypes = ["image/png", "image/jpeg", "image/webp"];
const maxImages = 8;
const maxImageBytes = 10 * 1024 * 1024;
const maxPromptBytes = 16 * 1024;
let imageKey = 0;

const notices: Record<PromptOutcome, string> = {
  sent: "Message sent.",
  session_changed:
    "Session changed. Review the latest messages before sending. Your draft is kept.",
  agent_blocked: "Agent is blocked. Answer at the keyboard, then try again.",
  failed:
    "Could not confirm delivery. Check the conversation before trying again. Your draft is kept.",
  cancelled: "Nothing was sent and the omp draft was not changed. Your draft is kept.",
};

function Attachment({
  image,
  disabled,
  remove,
  retry,
}: {
  image: ImageDraft;
  disabled: boolean;
  remove: () => void;
  retry: () => void;
}) {
  const preview = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const url = URL.createObjectURL(image.file);
    preview.current!.src = url;
    return () => URL.revokeObjectURL(url);
  }, [image.file]);

  return (
    <li className="flex min-w-0 items-center gap-3 rounded-md border border-border p-2">
      <img ref={preview} alt="" className="size-14 shrink-0 rounded-sm object-cover" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium" title={image.file.name}>
          {image.file.name}
        </p>
        <p className="text-xs text-muted-foreground" role="status">
          {image.phase === "uploading"
            ? "Uploading…"
            : image.phase === "ready"
              ? "Attached"
              : "Upload failed"}
        </p>
      </div>
      {image.phase === "failed" && (
        <Button disabled={disabled} onClick={retry}>
          Retry
        </Button>
      )}
      <Button
        variant="ghost"
        disabled={disabled}
        onClick={remove}
        aria-label={`Remove ${image.file.name}`}
      >
        Remove
      </Button>
    </li>
  );
}

export function Composer({
  pane,
  session,
  draft,
  draftCheck,
}: {
  pane: string;
  session?: string;
  draft: Draft;
  draftCheck: boolean;
}) {
  const field = useId();
  const picker = useRef<HTMLInputElement>(null);
  const [validation, setValidation] = useState("");
  const conflict = draft.conflict;
  useEffect(() => {
    if (session && conflict && conflict.session !== session)
      drafts.dispatch(pane, { type: "session-observed", session });
  }, [pane, session, conflict]);

  async function upload(image: ImageDraft) {
    try {
      const uploadId = await uploadAgentImage(image.file, AbortSignal.timeout(60_000));
      drafts.dispatch(pane, { type: "upload-finished", key: image.key, uploadId });
    } catch {
      drafts.dispatch(pane, { type: "upload-finished", key: image.key });
    }
  }

  function selectImages(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    const current = drafts.get(pane);
    if (current.sending || files.length === 0) return;
    let slots = maxImages - current.images.length;
    let rejected = false;
    for (const file of files) {
      if (slots === 0 || !imageTypes.includes(file.type) || file.size > maxImageBytes) {
        rejected = true;
        continue;
      }
      slots--;
      const image: ImageDraft = { file, key: ++imageKey, phase: "uploading" };
      drafts.dispatch(pane, { type: "add", image });
      void upload(image);
    }
    setValidation(rejected ? "Attach up to 8 PNG, JPEG, or WebP images, at most 10 MiB each." : "");
  }

  async function submit(action?: DraftAction) {
    const current = drafts.get(pane);
    if (
      !session ||
      current.revision !== draft.revision ||
      current.sending ||
      current.conflict !== conflict ||
      (!current.text.trim() && !current.images.length)
    )
      return;
    if (conflict ? !action || conflict.session !== session : action) return;
    const upload_ids: string[] = [];
    for (const image of current.images) {
      if (image.phase !== "ready") return;
      upload_ids.push(image.uploadId);
    }
    if (new TextEncoder().encode(current.text).length > maxPromptBytes) {
      setValidation("Message text must be at most 16 KiB.");
      return;
    }
    setValidation("");
    drafts.dispatch(pane, { type: "send-started" });
    let result: PromptResult | "failed";
    try {
      result = await sendAgentPrompt(
        pane,
        { text: current.text, upload_ids, session_id: session, ...action },
        AbortSignal.timeout(12_000),
      );
    } catch {
      result = "failed";
    }
    if (typeof result === "object")
      drafts.dispatch(pane, { type: "draft-conflict", conflict: { session, details: result } });
    else drafts.dispatch(pane, { type: "send-finished", outcome: result });
  }

  function send(event: FormEvent) {
    event.preventDefault();
    void submit();
  }

  const locked = draft.sending || conflict !== null;
  const canResolve = conflict !== null && conflict.session === session;
  const canSend =
    session &&
    !locked &&
    (draft.text.trim() || draft.images.length > 0) &&
    draft.images.every((image) => image.phase === "ready");
  return (
    <form className="panel min-w-0 shrink-0 space-y-2 p-2 sm:p-4" onSubmit={send}>
      <label htmlFor={field} className="sr-only">
        Message
      </label>
      <textarea
        id={field}
        rows={2}
        placeholder="Message"
        className="block max-h-36 min-h-14 w-full resize-y rounded-md border border-border bg-background px-3 py-2 text-base"
        value={draft.text}
        disabled={locked}
        maxLength={maxPromptBytes}
        onChange={(event) => drafts.dispatch(pane, { type: "text", text: event.target.value })}
      />
      {draft.images.length > 0 && (
        <ul aria-label="Attachments" className="max-h-24 space-y-2 overflow-y-auto">
          {draft.images.map((image) => (
            <Attachment
              key={image.key}
              image={image}
              disabled={locked}
              remove={() => drafts.dispatch(pane, { type: "remove", key: image.key })}
              retry={() => {
                drafts.dispatch(pane, { type: "upload-started", key: image.key });
                void upload(image);
              }}
            />
          ))}
        </ul>
      )}
      <input
        ref={picker}
        type="file"
        aria-label="Images"
        accept={imageTypes.join(",")}
        multiple
        hidden
        onChange={selectImages}
      />
      <div className="flex flex-wrap justify-between gap-2">
        <Button
          disabled={locked || draft.images.length >= maxImages}
          onClick={() => picker.current?.click()}
        >
          Add images
        </Button>
        <Button className="border-primary/50 text-primary" type="submit" disabled={!canSend}>
          {draft.sending ? "Sending…" : "Send"}
        </Button>
      </div>
      {conflict && (
        <section
          aria-labelledby={`${field}-draft`}
          className="space-y-2 rounded-md border border-warn/60 p-3"
        >
          <h2 id={`${field}-draft`} className="text-sm font-semibold">
            {conflict.details.code === "draft_changed"
              ? "The draft in the omp composer changed."
              : "The omp composer already holds an unsent draft."}
          </h2>
          <pre className="max-h-40 overflow-auto rounded-md bg-muted px-3 py-2 text-sm break-words whitespace-pre-wrap">
            {conflict.details.draft}
          </pre>
          <p className="text-sm text-muted-foreground">
            {canResolve
              ? "Overwrite clears that draft, then sends your message. Append sends the draft together with your message. Cancel changes nothing."
              : "This session is unavailable. You can cancel and keep your Pocket draft."}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              className="border-fail/60 text-fail"
              disabled={!canResolve}
              onClick={() =>
                void submit({
                  draft_action: "overwrite",
                  draft_sha256: conflict.details.draft_sha256,
                })
              }
            >
              Overwrite
            </Button>
            <Button disabled={!canResolve} onClick={() => void submit({ draft_action: "append" })}>
              Append
            </Button>
            <Button variant="ghost" onClick={() => drafts.dispatch(pane, { type: "draft-cancel" })}>
              Cancel
            </Button>
          </div>
        </section>
      )}
      {!draftCheck && (
        <p className="text-sm text-muted-foreground">
          Cannot see the composer; restart this omp session to enable the draft check.
        </p>
      )}
      {validation && (
        <p role="alert" className="text-sm text-warn">
          {validation}
        </p>
      )}
      {draft.outcome && (
        <p
          role="status"
          className={draft.outcome === "sent" ? "text-sm text-ok" : "text-sm text-warn"}
        >
          {notices[draft.outcome]}
        </p>
      )}
    </form>
  );
}
