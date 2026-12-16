// Entry of diagram.html, the hidden frame that runs Mermaid. Mermaid writes inline styles while it
// measures a diagram; the gateway allows them in this frame only, so the app keeps its strict policy.
import {
  connectMessage,
  type DiagramReply,
  type DiagramRequest,
} from "./shared/markdown/diagram-frame-messages";
import { renderDiagram } from "./shared/markdown/markdown-blocks";
import { renderMermaid } from "./shared/markdown/mermaid";

// The app hands over a private MessagePort once. WebKit does not report the parent as the
// message source, so trust comes from the same origin plus the port only the app holds.
function connect(event: MessageEvent) {
  const [port] = event.ports;
  if (event.origin !== location.origin || event.data !== connectMessage || !port) return;
  window.removeEventListener("message", connect);
  const reply = (message: DiagramReply) => port.postMessage(message);
  port.onmessage = ({ data }: MessageEvent<DiagramRequest>) => {
    const { id, source, scheme } = data;
    void renderDiagram(source, (text) => renderMermaid(text, scheme)).then((diagram) =>
      reply({ kind: "diagram", id, diagram }),
    );
  };
  reply({ kind: "ready" });
}

window.addEventListener("message", connect);
