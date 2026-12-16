import { useId, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { Outlet } from "react-router-dom";
import { agentsKey } from "../../core/agents-key";
import { Button } from "../../shared/components/ui/button";

export function AgentsAccess() {
  const revision = useSyncExternalStore(agentsKey.subscribe, agentsKey.snapshot);
  const field = useId();
  const input = useRef<HTMLInputElement>(null);
  const [failure, setFailure] = useState("");

  function unlock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const element = input.current!;
    const key = element.value.trim();
    element.value = "";
    if (!/^[A-Za-z0-9._~+/-]+=*$/.test(key)) {
      setFailure("Enter the Agents key without spaces or line breaks.");
      return;
    }
    setFailure(agentsKey.remember(key) ? "" : "This browser could not save the Agents key.");
  }

  if (revision === null) {
    return (
      <section className="space-y-4">
        <h1 className="text-2xl font-semibold tracking-tight">Agents</h1>
        <form className="panel max-w-md space-y-3 p-4" onSubmit={unlock}>
          <label htmlFor={field} className="block text-sm font-medium">
            Agents key
          </label>
          <input
            ref={input}
            id={field}
            className="min-h-12 w-full rounded-md border border-border bg-background px-3 text-base"
            type="password"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            required
          />
          <Button type="submit">Unlock Agents</Button>
          {failure && (
            <p role="alert" className="text-sm text-fail">
              {failure}
            </p>
          )}
        </form>
      </section>
    );
  }

  return (
    <Outlet
      key={revision}
      context={() =>
        setFailure(agentsKey.forget() ? "" : "This browser could not remove the Agents key.")
      }
    />
  );
}
