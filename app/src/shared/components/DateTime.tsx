import { useEffect, useRef, useState } from "react";
import { formatAge } from "../lib/relative-time";

const exactFormat = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
  timeZoneName: "short",
});

export function DateTime({ value, now = Date.now() }: { value: number | string; now?: number }) {
  const timer = useRef<number | undefined>(undefined);
  const revealStart = useRef<{ x: number; y: number } | null>(null);
  const [revealed, setRevealed] = useState(false);
  const date = new Date(value);
  const exact = exactFormat.format(date);

  function cancelHold() {
    window.clearTimeout(timer.current);
    revealStart.current = null;
  }

  useEffect(() => () => window.clearTimeout(timer.current), []);

  return (
    <time
      className="relative-time"
      dateTime={date.toISOString()}
      title={exact}
      tabIndex={0}
      data-revealed={revealed || undefined}
      onBlur={() => setRevealed(false)}
      onPointerDown={(event) => {
        if (event.pointerType !== "touch") return;
        cancelHold();
        if (revealed) {
          setRevealed(false);
          return;
        }
        revealStart.current = { x: event.clientX, y: event.clientY };
        timer.current = window.setTimeout(() => {
          setRevealed(true);
          timer.current = window.setTimeout(() => setRevealed(false), 4_000);
          revealStart.current = null;
        }, 500);
      }}
      onPointerMove={(event) => {
        const start = revealStart.current;
        if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10)
          cancelHold();
      }}
      onPointerUp={() => {
        if (revealStart.current) cancelHold();
      }}
      onPointerCancel={() => {
        if (revealStart.current) cancelHold();
      }}
    >
      <span className="relative-time-age">{formatAge(date.getTime(), now)}</span>
      <span className="relative-time-exact">{exact}</span>
    </time>
  );
}
