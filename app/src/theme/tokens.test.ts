import { describe, expect, it } from "vitest";
import { theme } from "./theme";
import { contrast, palette, statusTokens, themeCss, type Scheme } from "./tokens";

function variables(css: string, block: "root" | "light") {
  const light = css.indexOf("@media (prefers-color-scheme: light)");
  const text = block === "root" ? css.slice(0, light) : css.slice(light);
  return Object.fromEntries(
    [...text.matchAll(/--([\w-]+): ([^;]+);/g)].map(([, name, value]) => [name, value]),
  );
}

describe("theme CSS", () => {
  it("defines every token for dark by default and the colors again for light", () => {
    const css = themeCss(theme);
    const dark = variables(css, "root");
    const light = variables(css, "light");
    const colors = [
      "background",
      "card",
      "muted",
      "foreground",
      "muted-foreground",
      "border",
      "primary",
      "secondary",
      ...statusTokens,
    ];
    for (const name of colors) {
      expect(dark[name], name).toMatch(/^#[0-9a-f]{6}$/);
      expect(light[name], name).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(dark).toMatchObject({
      background: theme.schemes.dark.background,
      primary: theme.brand.primary,
      secondary: theme.brand.secondary,
      "pocket-radius-sm": theme.radius.sm,
      "pocket-radius-md": theme.radius.md,
      "pocket-radius-lg": theme.radius.lg,
      "pocket-font-sans": theme.font.sans,
      "pocket-font-mono": theme.font.mono,
      "icon-tile-dark": theme.iconTile.dark,
      "icon-tile-light": theme.iconTile.light,
    });
    expect(light.background).toBe(theme.schemes.light.background);
    expect(css).toMatch(/:root \{\n {2}color-scheme: dark;/);
    expect(css).toMatch(
      /@media \(prefers-color-scheme: light\) \{\n:root \{\n {2}color-scheme: light;/,
    );
  });

  it("changes the brand colors in both schemes from the config alone", () => {
    const changed = { ...theme, brand: { primary: "#ffb000", secondary: "#00c2ff" } };
    const css = themeCss(changed);
    const dark = variables(css, "root");
    const light = variables(css, "light");
    expect(dark.primary).toBe("#ffb000");
    expect(dark.secondary).toBe("#00c2ff");
    expect(light.primary).not.toBe(variables(themeCss(theme), "light").primary);
    expect(light.secondary).not.toBe(variables(themeCss(theme), "light").secondary);
  });

  it.each<Scheme>(["dark", "light"])(
    "keeps %s text colors at WCAG AA on every surface",
    (scheme) => {
      const colors = palette(theme, scheme);
      for (const text of [
        "foreground",
        "mutedForeground",
        "primary",
        "secondary",
        ...statusTokens,
      ] as const) {
        for (const surface of ["background", "card", "muted"] as const) {
          expect(
            contrast(colors[text], colors[surface]),
            `${text} on ${surface}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    },
  );

  it("keeps brand and status colors apart from each other", () => {
    for (const scheme of ["dark", "light"] as const) {
      const colors = palette(theme, scheme);
      const accents = ["primary", "secondary", ...statusTokens] as const;
      expect(new Set(accents.map((name) => colors[name])).size).toBe(accents.length);
    }
  });

  it("darkens a light-only color for light surfaces without changing readable ones", () => {
    const light = palette(
      { ...theme, brand: { primary: "#39ff88", secondary: "#123456" } },
      "light",
    );
    expect(light.secondary).toBe("#123456");
    // Just dark enough for the surface with the least contrast, so the hue stays bright.
    const { background, card, muted } = theme.schemes.light;
    const lowest = Math.min(...[background, card, muted].map((s) => contrast(light.primary, s)));
    expect(lowest).toBeGreaterThanOrEqual(theme.minContrast);
    expect(lowest).toBeLessThan(theme.minContrast + 0.1);
  });
});
