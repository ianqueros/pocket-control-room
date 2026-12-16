export const agentsRoute = "/agents";
export const conversationRoute = `${agentsRoute}/:pane`;

export function agentConversationPath(pane: string) {
  return `${agentsRoute}/${encodeURIComponent(pane)}`;
}
