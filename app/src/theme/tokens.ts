// Turns the theme config into resolved colors per scheme and the CSS variables the app reads.

export type Scheme = "dark" | "light";

export const statusTokens = ["ok", "warn", "fail", "stale", "pending", "flapping"] as const;
type StatusToken = (typeof statusTokens)[number];

// A type alias, not an interface, so a palette is a plain string record.
type Neutrals = {
  background: string;
  card: string;
  muted: string;
  foreground: string;
  mutedForeground: string;
  border: string;
};

export interface ThemeConfig {
  brand: { primary: string; secondary: string };
  status: Record<StatusToken, string>;
  schemes: Record<Scheme, Neutrals>;
  iconTile: { dark: string; light: string };
  minContrast: number;
  radius: { sm: string; md: string; lg: string };
  font: { sans: string; mono: string };
}

export type Palette = Neutrals & Record<"primary" | "secondary" | StatusToken, string>;

type Rgb = [number, number, number];

function parseHex(hex: string): Rgb {
  const match = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!match) throw new Error(`Theme colors must be #rrggbb, got ${hex}`);
  const value = Number.parseInt(match[1]!, 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255].map((c) => c / 255) as Rgb;
}

function toHex(rgb: Rgb) {
  return `#${rgb
    .map((c) =>
      Math.round(c * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const fromLinear = (c: number) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);

/** WCAG relative luminance. */
function luminance(hex: string) {
  const [r, g, b] = parseHex(hex).map(toLinear) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string) {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

// OKLCH conversion (Björn Ottosson's OKLab), used to change lightness without shifting the hue.
function toOklch(hex: string): Rgb {
  const [r, g, b] = parseHex(hex).map(toLinear) as Rgb;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return [L, Math.hypot(A, B), Math.atan2(B, A)];
}

function oklchToLinear([L, C, h]: Rgb): Rgb {
  const A = C * Math.cos(h);
  const B = C * Math.sin(h);
  const l = (L + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m = (L - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s = (L - 0.0894841775 * A - 1.291485548 * B) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

/** The color at lightness L with the same hue, chroma reduced until it fits in sRGB. */
function withLightness([, C, h]: Rgb, L: number) {
  let low = 0;
  let high = C;
  for (let i = 0; i < 24; i++) {
    const mid = (low + high) / 2;
    if (oklchToLinear([L, mid, h]).every((c) => c >= 0 && c <= 1)) low = mid;
    else high = mid;
  }
  const rgb = oklchToLinear([L, low, h]).map((c) => fromLinear(Math.min(1, Math.max(0, c))));
  return toHex(rgb as Rgb);
}

/**
 * Returns the color unchanged when it already reaches `min` contrast on every surface.
 * Otherwise moves its lightness (darker on light surfaces, lighter on dark) just far enough.
 */
export function readable(hex: string, surfaces: string[], min: number) {
  const passes = (color: string) => surfaces.every((surface) => contrast(color, surface) >= min);
  if (passes(hex)) return hex;
  const lch = toOklch(hex);
  const darken = surfaces.every((surface) => luminance(surface) > 0.18);
  let low = darken ? 0 : lch[0];
  let high = darken ? lch[0] : 1;
  for (let i = 0; i < 24; i++) {
    const mid = (low + high) / 2;
    const ok = passes(withLightness(lch, mid));
    // Keep the passing lightness closest to the original color.
    if (darken === ok) low = mid;
    else high = mid;
  }
  const result = withLightness(lch, darken ? low : high);
  if (!passes(result)) throw new Error(`No readable variant of ${hex} on ${surfaces.join(", ")}`);
  return result;
}

export function palette(config: ThemeConfig, scheme: Scheme): Palette {
  const neutrals = config.schemes[scheme];
  const surfaces = [neutrals.background, neutrals.card, neutrals.muted];
  const ink = (hex: string) => readable(hex, surfaces, config.minContrast);
  return {
    ...neutrals,
    primary: ink(config.brand.primary),
    secondary: ink(config.brand.secondary),
    ...(Object.fromEntries(
      statusTokens.map((token) => [token, ink(config.status[token])]),
    ) as Record<StatusToken, string>),
  };
}

const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

function declarations(values: Record<string, string>) {
  return Object.entries(values)
    .map(([name, value]) => `  --${kebab(name)}: ${value};`)
    .join("\n");
}

/** The CSS custom properties for the whole app: dark by default, light under the system setting. */
export function themeCss(config: ThemeConfig) {
  const shared = {
    pocketRadiusSm: config.radius.sm,
    pocketRadiusMd: config.radius.md,
    pocketRadiusLg: config.radius.lg,
    pocketFontSans: config.font.sans,
    pocketFontMono: config.font.mono,
    iconTileDark: config.iconTile.dark,
    iconTileLight: config.iconTile.light,
  };
  return [
    `:root {\n  color-scheme: dark;\n${declarations(shared)}\n${declarations(palette(config, "dark"))}\n}`,
    `@media (prefers-color-scheme: light) {\n:root {\n  color-scheme: light;\n${declarations(palette(config, "light"))}\n}\n}`,
    "",
  ].join("\n");
}
