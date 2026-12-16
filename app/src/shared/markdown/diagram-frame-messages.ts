import type { Scheme } from "../../theme/tokens";
import type { Diagram } from "./markdown-blocks";

/** Window message from the app to diagram.html; it carries the port for all later messages. */
export const connectMessage = "pocket-diagram-connect";

/** On the port, from the app to diagram.html. */
export type DiagramRequest = { id: number; source: string; scheme: Scheme };

/** On the port, from diagram.html to the app. */
export type DiagramReply = { kind: "ready" } | { kind: "diagram"; id: number; diagram: Diagram };
