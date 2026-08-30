export interface Therapist {
  id: string;
  name: string;
  title: string;
  modalities: string[];
  specialties: string[];
  rating: number;
  slots: string[];
}

export interface BookingIntent {
  therapistId: string;
  therapistName: string;
  slot: string;
  intakeSummary: string;
}

/**
 * An MCP `CallToolResult` — the shape a WebMCP tool's `execute()` must resolve
 * to. Agents read the `content` array; `isError` marks a call that did not do
 * what was asked (a failure, or a refusal such as a declined approval).
 */
export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

/**
 * A WebMCP tool descriptor, in the shape `document.modelContext.registerTool()`
 * expects. `execute` receives the call's AbortSignal via its second argument so
 * a long-running tool call can be cancelled by the agent.
 */
export interface WebMCPTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute: (args: any, options?: { signal?: AbortSignal }) => Promise<ToolResult>;
}
