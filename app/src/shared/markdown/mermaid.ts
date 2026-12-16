import { theme } from "../../theme/theme";
import { palette, type Scheme } from "../../theme/tokens";

let diagrams = 0;

/** Gives the SVG a fixed size from its viewBox so it can show as an image that fits the width. */
function sized(svg: string) {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = doc.documentElement;
  const [, , width, height] = (root.getAttribute("viewBox") ?? "").split(/\s+/).map(Number);
  if (width && height) {
    root.setAttribute("width", String(Math.ceil(width)));
    root.setAttribute("height", String(Math.ceil(height)));
    root.removeAttribute("style");
  }
  return new XMLSerializer().serializeToString(doc);
}

/** Renders Mermaid source to SVG text with the theme colors. Loads Mermaid on first use. */
export async function renderMermaid(source: string, scheme: Scheme) {
  // Lazy chunk: only pages with a diagram need Mermaid.
  const { default: mermaid } = await import("mermaid");
  const colors = palette(theme, scheme);
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    // Plain SVG text: the diagram shows as an image, where HTML labels are not reliable.
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    fontFamily: theme.font.sans,
    theme: "base",
    themeVariables: {
      darkMode: scheme === "dark",
      fontFamily: theme.font.sans,
      fontSize: "14px",
      background: colors.card,
      textColor: colors.foreground,
      lineColor: colors.mutedForeground,
      primaryColor: colors.muted,
      primaryTextColor: colors.foreground,
      primaryBorderColor: colors.primary,
      secondaryColor: colors.background,
      secondaryTextColor: colors.foreground,
      secondaryBorderColor: colors.secondary,
      tertiaryColor: colors.card,
      tertiaryTextColor: colors.foreground,
      tertiaryBorderColor: colors.border,
      clusterBkg: colors.background,
      clusterBorder: colors.border,
      edgeLabelBackground: colors.card,
      noteBkgColor: colors.muted,
      noteTextColor: colors.foreground,
      noteBorderColor: colors.secondary,
      actorBkg: colors.muted,
      actorBorder: colors.primary,
      actorTextColor: colors.foreground,
      signalColor: colors.mutedForeground,
      signalTextColor: colors.foreground,
    },
  });
  diagrams += 1;
  const { svg } = await mermaid.render(`pocket-diagram-${diagrams}`, source);
  return sized(svg);
}
