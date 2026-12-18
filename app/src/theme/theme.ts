// Pocket theme: every color, radius and font token. Components read these tokens only.
// Edit this file and rebuild to change the whole app. Set each color once: per scheme, tokens.ts
// adjusts only its lightness until text reaches minContrast, and the tests check WCAG AA.

import type { ThemeConfig } from "./tokens.ts";

export const theme: ThemeConfig = {
  // Brand accents for links, focus, active states and key highlights. Do not use them for large fills.
  brand: {
    primary: "#39ff88", // neon green
    secondary: "#ff3dd4", // magenta
  },
  // Check status colors. Keep them apart from the brand colors and from each other.
  // Each status also has its own symbol and word, so color is never the only signal.
  status: {
    ok: "#5ccfe6",
    warn: "#f2cf4a",
    fail: "#ff6b7a",
    stale: "#b8afa6",
    pending: "#9ba8ff",
    flapping: "#ff9a5a",
  },
  // Neutral surfaces and text. Dark is the main theme; light follows the system setting.
  schemes: {
    dark: {
      background: "#1b1816",
      card: "#0b0908",
      muted: "#2a2522",
      foreground: "#f6f3ef",
      mutedForeground: "#b3aba3",
      border: "#3a3532",
    },
    light: {
      background: "#f5f3f0",
      card: "#ffffff",
      muted: "#ebe7e2",
      foreground: "#1b1816",
      mutedForeground: "#5d5650",
      border: "#cdc6bf",
    },
  },
  // Tiles behind app and company marks, the same in both schemes: dark for light marks,
  // light for dark or thin marks.
  iconTile: { dark: "#0b0908", light: "#f6f3ef" },
  // Brand and status colors are adjusted per scheme until text reaches this contrast ratio
  // against every surface. WCAG AA needs 4.5.
  minContrast: 4.6,
  radius: {
    sm: "2px", // badges, chips, small marks
    md: "4px", // buttons, rows, inputs
    lg: "6px", // cards and panels
  },
  font: {
    sans: '"IBM Plex Sans", "Segoe UI", system-ui, sans-serif',
    mono: '"IBM Plex Mono", "SFMono-Regular", Consolas, "Liberation Mono", monospace',
  },
};
