import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vitest/config";
import { manifest } from "./src/theme/manifest.ts";
import { theme } from "./src/theme/theme.ts";
import { palette, themeCss } from "./src/theme/tokens.ts";

const themeModule = "virtual:pocket-theme.css";

// Builds the theme CSS variables, browser theme colors and web manifest from src/theme/theme.ts.
function pocketTheme(): Plugin {
  const manifestJson = () => JSON.stringify(manifest(theme), null, 2);
  return {
    name: "pocket-theme",
    resolveId: (id) => (id === themeModule ? `\0${themeModule}` : undefined),
    load: (id) => (id === `\0${themeModule}` ? themeCss(theme) : undefined),
    transformIndexHtml: () =>
      (["light", "dark"] as const).map((scheme) => ({
        tag: "meta",
        injectTo: "head",
        attrs: {
          name: "theme-color",
          content: palette(theme, scheme).background,
          media: `(prefers-color-scheme: ${scheme})`,
        },
      })),
    configureServer(server) {
      server.middlewares.use("/manifest.webmanifest", (_req, res) => {
        res.setHeader("Content-Type", "application/manifest+json");
        res.end(manifestJson());
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "manifest.webmanifest", source: manifestJson() });
      this.emitFile({
        type: "asset",
        fileName: "manifest-public.webmanifest",
        source: JSON.stringify({
          ...manifest(theme),
          name: "Control Room Pocket Public",
          short_name: "Pocket Public",
        }),
      });
    },
  };
}

export default defineConfig({
  plugins: [pocketTheme(), react(), tailwindcss()],
  // Keep font URLs on the same origin under the gateway's CSP. diagram.html is the Mermaid frame.
  build: {
    assetsInlineLimit: 0,
    rolldownOptions: { input: { main: "index.html", diagram: "diagram.html" } },
  },
  test: { include: ["src/**/*.test.ts"] },
});
