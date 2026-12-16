import { cn } from "../lib/utils";

// Codepoints avoid exposing ligature text while the local font loads.
const glyphs = {
  apps: "\ue5c3",
  archive: "\ue864",
  back: "\ue5c4",
  check: "\ue86c",
  chevron: "\ue5cf",
  copy: "\ue14d",
  difference: "\ueb7d",
  error: "\ue000",
  flapping: "\ue6e1",
  home: "\ue88a",
  offline: "\ue2c1",
  pending: "\ue88b",
  pulse: "\ueaa2",
  refresh: "\ue5d5",
  server: "\ue875",
  stale: "\ue8b5",
  tasks: "\ue85d",
  trash: "\ue872",
  warning: "\ue002",
} as const;

export type IconName = keyof typeof glyphs;

export function Icon({ name, className }: { name: IconName; className?: string }) {
  return (
    <span aria-hidden="true" className={cn("material-icon", className)} data-glyph={glyphs[name]} />
  );
}
