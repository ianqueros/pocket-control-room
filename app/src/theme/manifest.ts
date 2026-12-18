import { palette, type ThemeConfig } from "./tokens.ts";

/** The PWA manifest. The build writes it to /manifest.webmanifest with the dark theme colors. */
export function manifest(config: ThemeConfig) {
  const { background } = palette(config, "dark");
  return {
    id: "/",
    name: "Control Room Pocket",
    short_name: "Pocket",
    description: "System status and agent tasks.",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: background,
    theme_color: background,
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/icon-maskable.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
