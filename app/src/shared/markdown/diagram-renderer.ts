import type { Scheme } from "../../theme/tokens";
import { connectMessage, type DiagramReply, type DiagramRequest } from "./diagram-frame-messages";
import type { Diagram } from "./markdown-blocks";

const timeoutMs = 20_000;
const waiting = new Map<number, (diagram: Diagram) => void>();
let frame: Promise<MessagePort> | null = null;
let requests = 0;

/** A private port to the hidden diagram.html frame, created on first use and kept for the session. */
function rendererPort() {
  if (frame) return frame;
  const { promise, resolve } = Promise.withResolvers<MessagePort>();
  frame = promise;
  const channel = new MessageChannel();
  channel.port1.onmessage = ({ data: reply }: MessageEvent<DiagramReply>) => {
    if (reply.kind === "ready") {
      resolve(channel.port1);
    } else {
      waiting.get(reply.id)?.(reply.diagram);
      waiting.delete(reply.id);
    }
  };
  const iframe = document.createElement("iframe");
  iframe.src = "/diagram.html";
  iframe.title = "Diagram renderer";
  iframe.className = "diagram-renderer";
  iframe.tabIndex = -1;
  iframe.setAttribute("aria-hidden", "true");
  // Module scripts run before load, so the frame is listening by then.
  iframe.addEventListener(
    "load",
    () => iframe.contentWindow?.postMessage(connectMessage, location.origin, [channel.port2]),
    { once: true },
  );
  document.body.append(iframe);
  return promise;
}

/** Renders Mermaid source to SVG text in the renderer frame. Never rejects. */
export function renderInFrame(source: string, scheme: Scheme) {
  requests += 1;
  const id = requests;
  const { promise, resolve } = Promise.withResolvers<Diagram>();
  const timer = window.setTimeout(() => {
    waiting.delete(id);
    resolve({ kind: "error", message: "The diagram renderer did not answer." });
  }, timeoutMs);
  waiting.set(id, (diagram) => {
    window.clearTimeout(timer);
    resolve(diagram);
  });
  void rendererPort().then((port) =>
    port.postMessage({ id, source, scheme } satisfies DiagramRequest),
  );
  return promise;
}
