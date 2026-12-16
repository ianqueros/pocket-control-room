import { Icon, type IconName } from "../../shared/components/Icon";

type GroupIconSource = { glyph: IconName } | { image: string; tile?: "dark" | "light" };

// App and company marks live in public/brand/ (copied and optimized; never linked from outside).
// The public demo ships fictional marks; replace them with your own groups' marks.
// - Pocket: the app icon, public/icons/pocket.svg
// `tile` puts a tile behind marks that have no background of their own: light behind the thin,
// dark-red Acme mark, dark behind the light Initech monogram.
const groupIcons: Partial<Record<string, GroupIconSource>> = {
  Acme: { image: "/brand/acme.svg", tile: "light" },
  Globex: { image: "/brand/globex.svg" },
  Initech: { image: "/brand/initech.svg", tile: "dark" },
  Pocket: { image: "/icons/pocket.svg" },
  vps: { glyph: "server" },
  Backups: { glyph: "archive" },
  "Deployed files": { glyph: "difference" },
};

export function GroupIcon({ name }: { name: string }) {
  const source = (Object.hasOwn(groupIcons, name) && groupIcons[name]) || { glyph: "apps" };
  return (
    <span className="grid size-7 shrink-0 place-items-center" data-testid="group-icon">
      {"glyph" in source ? (
        <Icon name={source.glyph} className="text-2xl text-primary" />
      ) : (
        <span className="brand-tile size-7" data-tile={source.tile}>
          <img src={source.image} alt="" width={28} height={28} decoding="async" />
        </span>
      )}
    </span>
  );
}
