import { memo, type MouseEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Lightbox, type LightboxImage } from "../components/Lightbox";
import { splitMermaid } from "./markdown-blocks";
import { MermaidDiagram } from "./MermaidDiagram";

// React rewrites innerHTML for each new prop object, even when the HTML string hasn't changed.
// Leave the DOM alone on unrelated renders so scrollable content keeps its position.
const HtmlPart = memo(function HtmlPart({ html }: { html: string }) {
  return <div className="contents" dangerouslySetInnerHTML={{ __html: html }} />;
});

/** Displays HTML from the Tasks API or renderMarkdownText. Never pass raw Markdown here. */
export function Markdown({ html, task }: { html: string; task?: { hash: string; key: string } }) {
  const container = useRef<HTMLDivElement>(null);
  const scrolled = useRef<string>(null);
  const { hash = "", key = "" } = task ?? {};
  useLayoutEffect(() => {
    if (!hash || scrolled.current === key) return;
    let id: string;
    try {
      id = decodeURIComponent(hash.slice(1));
    } catch {
      return;
    }
    const target = container.current?.querySelector(`#${CSS.escape(id)}`);
    if (target) {
      target.scrollIntoView();
      scrolled.current = key;
    }
  }, [hash, html, key]);

  const parts = useMemo(() => splitMermaid(html), [html]);
  const [image, setImage] = useState<LightboxImage | null>(null);

  function openTaskImage(event: MouseEvent) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const img = (event.target as Element).closest("a.task-image")?.querySelector("img");
    if (!img) return;
    event.preventDefault();
    setImage({ src: img.src, alt: img.alt });
  }

  return (
    <>
      <div ref={container} className="markdown" onClick={task ? openTaskImage : undefined}>
        {parts.map((part, index) =>
          part.kind === "html" ? (
            <HtmlPart key={index} html={part.html} />
          ) : (
            <MermaidDiagram key={index} source={part.source} onOpen={setImage} />
          ),
        )}
      </div>
      {(task || image) && <Lightbox image={image} onClose={() => setImage(null)} />}
    </>
  );
}
