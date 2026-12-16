import { useState, type ReactNode } from "react";
import { Icon } from "./Icon";
import { Button } from "./ui/button";

export function Evidence({
  label = "Evidence",
  children,
}: {
  label?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="group rounded-md border border-border bg-background"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md px-3 text-sm font-medium text-primary [&::-webkit-details-marker]:hidden">
        <Icon name="chevron" className="text-lg group-open:rotate-180" />
        {label}
      </summary>
      {open && <div className="space-y-3 px-3 pb-3">{children}</div>}
    </details>
  );
}

export function EvidenceJson({ value }: { value: object }) {
  const [message, setMessage] = useState("");
  const json = JSON.stringify(value, null, 2);

  async function copy() {
    try {
      await navigator.clipboard.writeText(json);
      setMessage("JSON copied.");
    } catch {
      setMessage("Could not copy. Select the JSON to copy it.");
    }
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Button onClick={() => void copy()}>
          <Icon name="copy" className="text-lg" /> Copy JSON
        </Button>
        <span role="status" className="text-xs text-muted-foreground">
          {message}
        </span>
      </div>
      <pre
        tabIndex={0}
        className="max-h-72 overflow-auto rounded-md border border-border bg-card p-3 font-mono text-xs wrap-anywhere whitespace-pre-wrap"
      >
        {json}
      </pre>
    </div>
  );
}
