import { Marked } from "marked";

const markdownText = new Marked({
  renderer: {
    html: () => "",
    image: () => "",
    link({ href, tokens }) {
      // Only absolute HTTP(S) destinations use Marked's default, escaped link renderer.
      return /^https?:\/\//i.test(href) ? false : this.parser.parseInline(tokens);
    },
  },
  walkTokens(token) {
    // Marked normally leaves text inside raw tags such as <kbd> unescaped.
    if (token.type === "text" && token.escaped) token.escaped = false;
  },
});

/** Converts untrusted Markdown to HTML without raw tags, images, or non-HTTP(S) links. */
export function renderMarkdownText(text: string): string {
  return markdownText.parse(text, { async: false });
}

export type MarkdownPart = { kind: "html"; html: string } | { kind: "mermaid"; source: string };

// Goldmark and Marked render a ```mermaid fence in this form, with HTML-escaped code text.
const mermaidBlock = /<pre><code class="language-mermaid">([\s\S]*?)<\/code><\/pre>\n?/g;
const entities: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
};

/** Splits rendered HTML into HTML parts and Mermaid diagram sources, in document order. */
export function splitMermaid(html: string): MarkdownPart[] {
  const parts: MarkdownPart[] = [];
  let last = 0;
  for (const match of html.matchAll(mermaidBlock)) {
    if (match.index > last) parts.push({ kind: "html", html: html.slice(last, match.index) });
    const source = match[1]!.replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => entities[entity]!);
    parts.push({ kind: "mermaid", source });
    last = match.index + match[0].length;
  }
  if (last < html.length || parts.length === 0)
    parts.push({ kind: "html", html: html.slice(last) });
  return parts;
}

export type Diagram = { kind: "svg"; svg: string } | { kind: "error"; message: string };

/** Short, single-line text for a diagram that did not render. */
export function diagramError(error: unknown) {
  const raw = error instanceof Error ? error.message : String(error);
  const line = raw.split("\n").find((text) => text.trim() !== "") ?? "";
  const message = line.trim() || "Unknown error";
  return message.length > 160 ? `${message.slice(0, 159)}…` : message;
}

/** Renders one diagram; a failure becomes an error result instead of an exception. */
export async function renderDiagram(
  source: string,
  render: (source: string) => Promise<string>,
): Promise<Diagram> {
  try {
    return { kind: "svg", svg: await render(source) };
  } catch (error) {
    return { kind: "error", message: diagramError(error) };
  }
}
