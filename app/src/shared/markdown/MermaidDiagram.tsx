import { useEffect, useState, useSyncExternalStore } from "react";
import { Icon } from "../components/Icon";
import { renderInFrame } from "./diagram-renderer";

const lightQuery = "(prefers-color-scheme: light)";

function useColorScheme() {
  return useSyncExternalStore(
    (onChange) => {
      const query = matchMedia(lightQuery);
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    },
    () => (matchMedia(lightQuery).matches ? "light" : "dark"),
  );
}

type View =
  | { kind: "loading" }
  | { kind: "image"; url: string }
  | { kind: "error"; message: string };

export function MermaidDiagram({
  source,
  onOpen,
}: {
  source: string;
  onOpen: (image: { src: string; alt: string }) => void;
}) {
  const scheme = useColorScheme();
  const [view, setView] = useState<View>({ kind: "loading" });

  useEffect(() => {
    let cancelled = false;
    let url: string | undefined;
    void renderInFrame(source, scheme).then((diagram) => {
      if (cancelled) return;
      if (diagram.kind === "error") return setView(diagram);
      // An image keeps the diagram's own styles apart from the page's strict style policy.
      url = URL.createObjectURL(new Blob([diagram.svg], { type: "image/svg+xml" }));
      setView({ kind: "image", url });
    });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [source, scheme]);

  if (view.kind === "error") {
    return (
      <figure className="mermaid-figure space-y-2" data-diagram="error">
        <figcaption className="flex items-center gap-2 text-sm font-semibold text-fail">
          <Icon name="error" className="text-lg" />
          Diagram did not render: {view.message}
        </figcaption>
        <pre>
          <code>{source}</code>
        </pre>
      </figure>
    );
  }
  return (
    <figure className="mermaid-figure" data-diagram={view.kind}>
      {view.kind === "loading" ? (
        <p role="status" className="text-sm text-muted-foreground">
          Rendering diagram…
        </p>
      ) : (
        <button
          type="button"
          className="block w-full cursor-zoom-in"
          aria-label="Open diagram full size"
          onClick={() => onOpen({ src: view.url, alt: "Diagram" })}
        >
          <img src={view.url} alt="Diagram" />
        </button>
      )}
      <details className="mt-2 text-sm">
        <summary className="cursor-pointer text-muted-foreground">Diagram source</summary>
        <pre className="mt-2">
          <code>{source}</code>
        </pre>
      </details>
    </figure>
  );
}
