import { describe, expect, it } from "vitest";
import { diagramError, renderDiagram, renderMarkdownText, splitMermaid } from "./markdown-blocks";

describe("renderMarkdownText", () => {
  it("renders Markdown formatting, code, lists, and HTTP(S) links", () => {
    const html = renderMarkdownText(
      "# Hello\n\n**Bold** and *emphasis* with `a < b`.\n\n" +
        "- [HTTP](http://example.test/)\n- [HTTPS](https://example.test/)\n",
    );
    expect(html).toContain("<h1>Hello</h1>");
    expect(html).toContain(
      "<strong>Bold</strong> and <em>emphasis</em> with <code>a &lt; b</code>",
    );
    expect(html).toContain('<ul>\n<li><a href="http://example.test/">HTTP</a></li>');
    expect(html).toContain('<li><a href="https://example.test/">HTTPS</a></li>\n</ul>');
  });

  it("feeds Markdown Mermaid fences through the same split as task HTML", () => {
    const source = `flowchart LR\n  A["x & y's <tag>"] --> B\n`;
    const html = renderMarkdownText(
      "Before\n\n```mermaid\n" + source + "```\n\n```js\nconsole.log('<img>')\n```\n",
    );
    expect(splitMermaid(html)).toEqual([
      { kind: "html", html: "<p>Before</p>\n" },
      { kind: "mermaid", source },
      {
        kind: "html",
        html: '<pre><code class="language-js">console.log(&#39;&lt;img&gt;&#39;)\n</code></pre>\n',
      },
    ]);
  });

  it("does not emit images or HTML from either inline or block input", () => {
    const html = renderMarkdownText(
      [
        'Inline <img src="https://example.test/raw" onerror="alert(1)"> plus ' +
          "![direct](https://example.test/direct) and ![reference][image].",
        "",
        "Still text <kbd><im<b>g src=https://example.test/split onerror=alert(1)></kbd>.",
        "",
        '<pre><code class="language-mermaid">flowchart LR; A-->B</code></pre>',
        "",
        "[image]: https://example.test/reference",
      ].join("\n"),
    );
    expect(html).toContain("<p>Inline ");
    expect(html).toContain("Still text &lt;img src=");
    expect(html).not.toMatch(/<(?:img|kbd|b|pre|script)\b/i);
    expect(html).not.toMatch(/https:\/\/example\.test\/(?:raw|direct|reference)/);
    expect(splitMermaid(html)).toEqual([{ kind: "html", html }]);
  });

  it.each([
    "javascript:alert(1)",
    "JaVaScRiPt&#58;alert(1)",
    "java&#x09;script:alert(1)",
    "data:text/html;base64,PHNjcmlwdD4=",
    "mailto:pocket@example.test",
    "//example.test/relative",
    "/relative",
    "#anchor",
  ])("keeps the label without linking to %s", (destination) => {
    expect(renderMarkdownText(`[**label**](<${destination}>)`)).toBe(
      "<p><strong>label</strong></p>\n",
    );
  });
});

describe("splitMermaid", () => {
  it("finds Mermaid fences in order and decodes their source", () => {
    const html = [
      "<h1>Plan</h1>\n",
      '<pre><code class="language-mermaid">flowchart LR\n  A[&quot;x &amp; y&quot;] --&gt; B&lt;br&gt;\n</code></pre>\n',
      "<p>Between</p>\n",
      '<pre><code class="language-mermaid">graph TD; C--&gt;D\n</code></pre>\n',
    ].join("");
    expect(splitMermaid(html)).toEqual([
      { kind: "html", html: "<h1>Plan</h1>\n" },
      { kind: "mermaid", source: 'flowchart LR\n  A["x & y"] --> B<br>\n' },
      { kind: "html", html: "<p>Between</p>\n" },
      { kind: "mermaid", source: "graph TD; C-->D\n" },
    ]);
  });

  it("decodes each entity once", () => {
    const html = '<pre><code class="language-mermaid">A[&amp;lt;tag&amp;gt;]\n</code></pre>\n';
    expect(splitMermaid(html)).toEqual([{ kind: "mermaid", source: "A[&lt;tag&gt;]\n" }]);
  });

  it("leaves other code blocks and plain HTML as HTML", () => {
    const html =
      '<pre><code class="language-js">mermaid()\n</code></pre>\n<pre><code>graph TD\n</code></pre>\n<p>language-mermaid</p>\n';
    expect(splitMermaid(html)).toEqual([{ kind: "html", html }]);
    expect(splitMermaid("")).toEqual([{ kind: "html", html: "" }]);
  });
});

describe("renderDiagram", () => {
  it("returns the SVG of a diagram that renders", async () => {
    await expect(renderDiagram("graph TD; A-->B", async () => "<svg></svg>")).resolves.toEqual({
      kind: "svg",
      svg: "<svg></svg>",
    });
  });

  it("turns a render failure into a short error", async () => {
    const failure = new Error(
      "Parse error on line 2:\ngraph TD; A--\n-------------^\nExpecting 'NODE'",
    );
    await expect(
      renderDiagram("graph TD; A--", async () => {
        throw failure;
      }),
    ).resolves.toEqual({ kind: "error", message: "Parse error on line 2:" });
  });
});

describe("diagramError", () => {
  it("keeps one line of at most 160 characters", () => {
    expect(diagramError(new Error(`\n  ${"x".repeat(300)}\nmore`))).toBe(`${"x".repeat(159)}…`);
    expect(diagramError("No diagram type detected")).toBe("No diagram type detected");
    expect(diagramError(new Error(""))).toBe("Unknown error");
  });
});
