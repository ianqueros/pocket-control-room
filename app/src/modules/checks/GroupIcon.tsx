import { useState } from "react";

function initials(name: string) {
  const letters = name
    .trim()
    .split(/\s+/u, 2)
    .map((word) => {
      const point = word.codePointAt(0);
      return point === undefined ? "" : String.fromCodePoint(point);
    });
  return Array.from(letters.join("").toUpperCase()).slice(0, 2).join("");
}

export function GroupIcon({ name, image }: { name: string; image?: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <span
      aria-hidden="true"
      className="grid size-7 shrink-0 place-items-center overflow-hidden rounded-md bg-muted text-xs font-semibold text-primary"
      data-testid="group-icon"
    >
      {image && !failed ? (
        <img
          src={image}
          alt=""
          width={28}
          height={28}
          decoding="async"
          referrerPolicy="no-referrer"
          className="size-7 object-contain"
          onError={() => setFailed(true)}
        />
      ) : (
        initials(name)
      )}
    </span>
  );
}
