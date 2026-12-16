import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { sendAgentPassword, type PasswordPrompt } from "../../core/agents-api";
import { Icon } from "../../shared/components/Icon";
import { Button } from "../../shared/components/ui/button";

export function PasswordBanner({
  prompt,
  onFinish,
}: {
  prompt: PasswordPrompt;
  onFinish: (outcome: "sent" | "password_prompt_changed") => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController>(null);
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const location = [prompt.workspace, prompt.tab, prompt.name].filter(Boolean).join(" / ");

  useEffect(() => {
    function hide() {
      if (document.visibilityState === "hidden" && input.current) input.current.value = "";
    }
    document.addEventListener("visibilitychange", hide);
    return () => {
      pending.current?.abort();
      document.removeEventListener("visibilitychange", hide);
    };
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const field = input.current;
    if (!field || pending.current || !field.value) return;
    const request = new AbortController();
    pending.current = request;
    setSending(true);
    setFailed(false);
    const delivery = sendAgentPassword(
      prompt.pane_id,
      { secret: field.value, fingerprint: prompt.fingerprint },
      AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]),
    );
    field.value = "";
    try {
      const outcome = await delivery;
      if (!request.signal.aborted) onFinish(outcome);
    } catch {
      if (!request.signal.aborted) setFailed(true);
    } finally {
      pending.current = null;
      if (!request.signal.aborted) setSending(false);
    }
  }

  return (
    <section aria-labelledby={`${id}-title`} className="panel space-y-2 border-warn/50 px-4 py-3">
      <h2 id={`${id}-title`} className="flex items-center gap-2 font-semibold text-warn">
        <Icon name="warning" className="text-xl" /> Password requested
      </h2>
      <p className="text-sm text-muted-foreground wrap-anywhere">{location || prompt.pane_id}</p>
      <p className="text-sm wrap-anywhere">{prompt.prompt}</p>
      {open ? (
        <form className="space-y-2" onSubmit={submit}>
          <label htmlFor={id} className="block text-sm font-medium">
            Password
          </label>
          <input
            ref={input}
            id={id}
            className="min-h-12 w-full rounded-md border border-border bg-background px-3 text-base"
            type="password"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            maxLength={256}
            required
            disabled={sending}
          />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={sending}>
              {sending ? "Sending…" : "Send password"}
            </Button>
            <Button
              variant="ghost"
              disabled={sending}
              onClick={() => {
                setOpen(false);
                setFailed(false);
              }}
            >
              Cancel
            </Button>
          </div>
          {failed && (
            <p role="alert" className="text-sm text-fail">
              Could not confirm password submission. Check the pane before trying again.
            </p>
          )}
        </form>
      ) : (
        <Button onClick={() => setOpen(true)}>Enter password</Button>
      )}
    </section>
  );
}
