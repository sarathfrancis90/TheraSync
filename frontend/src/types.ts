export interface Therapist {
  id: string;
  name: string;
  title: string;
  modalities: string[];
  specialties: string[];
  rating: number;
  slots: string[];
  /** Attributable match score from the backend, present on triage results. */
  matchScore?: number;
  /** Human-readable reasons behind the score, e.g. "practises CBT". */
  matchReasons?: string[];
}

export interface BookingIntent {
  therapistId: string;
  therapistName: string;
  slot: string;
  /** Exactly what the agent supplied — shown to the human, never stored. */
  originalSummary: string;
  /** What will actually be stored and handed back to the agent. */
  redactedSummary: string;
  redactions: Array<{ type: string; count: number }>;
}

/** How much damage a tool call can do, surfaced in the governance log. */
export type RiskTier = "READ" | "REVERSIBLE" | "IRREVERSIBLE";

export type AuditStatus =
  | "RUNNING"
  | "ALLOWED"
  | "REFUSED"
  | "AWAITING_APPROVAL"
  | "REJECTED"
  | "CANCELLED"
  | "ERROR";

export interface AuditEntry {
  id: string;
  time: Date;
  tool: string;
  tier: RiskTier;
  status: AuditStatus;
  detail: string;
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
