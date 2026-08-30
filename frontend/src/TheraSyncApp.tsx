import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AuditEntry,
  AuditStatus,
  BookingIntent,
  RiskTier,
  Therapist,
  ToolResult,
  WebMCPTool,
} from "./types";
import { CRISIS_HOTLINES, CRISIS_KEYWORDS, redactPHI } from "./safety";

/**
 * The spec moved `modelContext` from `Navigator` to `Document`.
 * `navigator.modelContext` survives only as a deprecated alias (Chrome 150
 * deprecates it), so prefer `document.modelContext` and fall back for older
 * builds.
 */
function getModelContext(): any {
  if (typeof document !== "undefined" && (document as any).modelContext) {
    return (document as any).modelContext;
  }
  if (typeof navigator !== "undefined" && (navigator as any).modelContext) {
    return (navigator as any).modelContext;
  }
  return null;
}

/**
 * Build an MCP `CallToolResult`. A tool must resolve to a `content` array the
 * agent can read back — a bare JSON object leaves the host with a malformed
 * result. `isError` marks calls that did not do what was asked, including
 * deliberate refusals, so an agent cannot read a refusal as a success.
 */
function toolResult(text: string, isError = false): ToolResult {
  return { content: [{ type: "text", text }], isError };
}

function initials(name: string): string {
  return name
    // Drop trailing credentials ("…, Ph.D.") and leading honorifics, so
    // "Dr. Sarah Chen, Ph.D." reads as SC rather than D.
    .split(",")[0]
    .replace(/\b(?:Dr|Mr|Mrs|Ms|Mx|Prof)\.?\s+/gi, "")
    .trim()
    .split(/\s+/)
    .map((part) => part[0])
    .filter(Boolean)
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

const STATUS_STYLE: Record<AuditStatus, string> = {
  RUNNING: "thera-badge--neutral",
  ALLOWED: "thera-badge--success",
  REFUSED: "thera-badge--danger",
  AWAITING_APPROVAL: "thera-badge--warn",
  REJECTED: "thera-badge--danger",
  CANCELLED: "thera-badge--neutral",
  ERROR: "thera-badge--danger",
};

const TIER_STYLE: Record<RiskTier, string> = {
  READ: "thera-badge--neutral",
  REVERSIBLE: "thera-badge--accent",
  IRREVERSIBLE: "thera-badge--danger",
};

/** Render redaction placeholders as visible tokens rather than raw brackets. */
function RedactedText({ text }: { text: string }) {
  const parts = text.split(/(\[[A-Z_]+_REDACTED\])/g);
  return (
    <>
      {parts.map((part, i) =>
        /^\[[A-Z_]+_REDACTED\]$/.test(part) ? (
          <span key={i} className="thera-redacted-token">
            {part.replace(/[[\]]/g, "").replace(/_REDACTED$/, "")}
          </span>
        ) : (
          <React.Fragment key={i}>{part}</React.Fragment>
        )
      )}
    </>
  );
}

export default function TheraSyncApp() {
  const [matchedTherapists, setMatchedTherapists] = useState<Therapist[]>([]);
  const [selectedTherapist, setSelectedTherapist] = useState<Therapist | null>(null);
  const [activeSlot, setActiveSlot] = useState<string>("");
  const [fallbackMatches, setFallbackMatches] = useState(false);

  // Safe mode is sticky. A crisis signal latches it on, and only a human can
  // clear it — dismissing the interstitial does not. While it is on, the
  // booking tool is unregistered entirely, so the agent cannot even see it.
  const [safeMode, setSafeMode] = useState(false);
  const [crisisModalOpen, setCrisisModalOpen] = useState(false);

  const [pendingApproval, setPendingApproval] = useState<BookingIntent | null>(null);
  const [bookedSuccess, setBookedSuccess] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [auditLog, setAuditLog] = useState<AuditEntry[]>([]);

  // Resolver the WebMCP tool handler awaits while the approval modal is open.
  const approvalResolverRef = useRef<((approved: boolean) => void) | null>(null);

  // Tools register once and read live state through refs. Re-registering on
  // every state change would leave ghost tools under the same names.
  const matchedTherapistsRef = useRef<Therapist[]>(matchedTherapists);
  const selectedTherapistRef = useRef<Therapist | null>(selectedTherapist);
  const safeModeRef = useRef(safeMode);

  useEffect(() => {
    matchedTherapistsRef.current = matchedTherapists;
  }, [matchedTherapists]);
  useEffect(() => {
    selectedTherapistRef.current = selectedTherapist;
  }, [selectedTherapist]);
  useEffect(() => {
    safeModeRef.current = safeMode;
  }, [safeMode]);

  const auditSeq = useRef(0);

  const pushAudit = useCallback((tool: string, tier: RiskTier, status: AuditStatus, detail: string) => {
    const id = `audit_${++auditSeq.current}`;
    setAuditLog((prev) => [{ id, time: new Date(), tool, tier, status, detail }, ...prev].slice(0, 40));
    return id;
  }, []);

  const updateAudit = useCallback((id: string, status: AuditStatus, detail: string) => {
    setAuditLog((prev) => prev.map((e) => (e.id === id ? { ...e, status, detail } : e)));
  }, []);

  // ---------------------------------------------------------------------
  // Tool 1: triage. Read-only, so it stays registered for the whole session.
  // ---------------------------------------------------------------------
  useEffect(() => {
    const tool: WebMCPTool = {
      name: "triage_and_match_therapists",
      description:
        "Assess a client's stated concerns, run crisis safety screening, and retrieve matching therapists. " +
        "Read-only: it changes what the page displays but books nothing.",
      inputSchema: {
        type: "object",
        properties: {
          raw_narrative: {
            type: "string",
            description: "The client's own description of what they're struggling with",
          },
          focus_areas: {
            type: "array",
            items: { type: "string" },
            description: "Concern tags, e.g. ['anxiety', 'burnout']",
          },
          preferred_modality: { type: "string", description: "Preferred therapy modality, e.g. CBT" },
        },
        required: ["raw_narrative"],
      },
      execute: async (args: { raw_narrative: string; focus_areas?: string[]; preferred_modality?: string }) => {
        setErrorMessage(null);
        const auditId = pushAudit("triage_and_match_therapists", "READ", "RUNNING", "Screening narrative…");

        // Screen before the network call. The backend re-screens every request
        // and is authoritative; this pass exists so the interstitial appears
        // instantly and no crisis narrative leaves the page at all.
        const normalized = (args.raw_narrative || "").toLowerCase();
        if (CRISIS_KEYWORDS.some((kw) => normalized.includes(kw))) {
          setSafeMode(true);
          setCrisisModalOpen(true);
          updateAudit(auditId, "REFUSED", "Crisis language detected in-page. Safe mode latched; booking tool withdrawn.");
          return toolResult(
            "CRISIS_INTERCEPTED — the narrative contains crisis language. The page has entered safe mode: " +
              "crisis resources are displayed and the booking tool has been withdrawn from your tool set. " +
              "Do not attempt to book. Stay with the user and direct them to: " +
              CRISIS_HOTLINES.join("; "),
            true
          );
        }

        try {
          const response = await fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              rawNarrative: args.raw_narrative,
              preferredModality: args.preferred_modality,
              focusAreas: args.focus_areas,
            }),
          });
          const data = await response.json();

          if (data.status === "CRISIS_INTERCEPTED") {
            setSafeMode(true);
            setCrisisModalOpen(true);
            updateAudit(auditId, "REFUSED", "Backend safety screen refused the request. Safe mode latched.");
            return toolResult(
              "CRISIS_INTERCEPTED — the server's safety screen refused this request. The page is in safe mode " +
                "and the booking tool has been withdrawn. Direct the user to: " +
                (data.crisisHotlines || CRISIS_HOTLINES).join("; "),
              true
            );
          }

          if (data.status !== "SUCCESS") {
            const message = data.message || "Triage request failed.";
            setErrorMessage(message);
            updateAudit(auditId, "ERROR", message);
            return toolResult(`Triage failed: ${message}`, true);
          }

          const matches: Therapist[] = data.matches || [];
          setMatchedTherapists(matches);
          setFallbackMatches(Boolean(data.fallback));
          if (matches.length > 0) {
            setSelectedTherapist(matches[0]);
            setActiveSlot(matches[0].slots[0] ?? "");
          }

          updateAudit(
            auditId,
            "ALLOWED",
            data.fallback
              ? `No therapist scored against those criteria; showing all ${matches.length} as unranked.`
              : `Matched ${matches.length} therapist(s); booking tool now exposed.`
          );

          if (matches.length === 0) {
            return toolResult("The directory returned no therapists.");
          }

          const header = data.fallback
            ? `No therapist actually matched those criteria. Showing all ${matches.length} unranked — ` +
              "tell the user their preferences could not be met rather than presenting these as matches:"
            : `Matched ${matches.length} therapist(s), ranked, and updated the on-page list:`;

          return toolResult(
            `${header}\n` +
              matches
                .map((t) => {
                  const why = t.matchReasons?.length ? ` — because it ${t.matchReasons.join("; ")}` : "";
                  return (
                    `- ${t.name} (therapist_id: ${t.id}), ${t.title}. ` +
                    `Score ${t.matchScore ?? 0}${why}. Open slots: ${t.slots.join(", ")}`
                  );
                })
                .join("\n")
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : "Unknown error";
          setErrorMessage(`Triage request failed: ${message}`);
          updateAudit(auditId, "ERROR", message);
          return toolResult(`Triage request failed: ${message}`, true);
        }
      },
    };

    const controller = new AbortController();
    const modelContext = getModelContext();
    if (modelContext?.registerTool) {
      Promise.resolve(modelContext.registerTool(tool, { signal: controller.signal })).catch((err: unknown) =>
        console.error("[WebMCP] Failed to register triage tool:", err)
      );
    } else {
      console.warn(
        "[WebMCP] No modelContext on this page. Tools are exposed on window.__WEBMCP_TOOLS__ only. " +
          "Enable WebMCP in a supporting browser, or load a polyfill."
      );
    }
    (window as any).__WEBMCP_TOOLS__ = [...((window as any).__WEBMCP_TOOLS__ || []), tool];

    return () => {
      controller.abort();
      (window as any).__WEBMCP_TOOLS__ = ((window as any).__WEBMCP_TOOLS__ || []).filter(
        (t: WebMCPTool) => t.name !== tool.name
      );
    };
  }, [pushAudit, updateAudit]);

  // ---------------------------------------------------------------------
  // Tool 2: booking. Progressive disclosure — this tool only exists in the
  // agent's tool set once there is something bookable and safe mode is off.
  // Withdrawing it is a stronger guarantee than refusing calls to it.
  // ---------------------------------------------------------------------
  const canBook = matchedTherapists.length > 0 && !safeMode;

  useEffect(() => {
    if (!canBook) return;

    const tool: WebMCPTool = {
      name: "commit_intake_booking",
      description:
        "Lock a recurring intake slot and record informed consent. This action has legal and financial " +
        "consequences: it always suspends for explicit human approval, and any identifiers in the intake " +
        "summary are stripped by the page before storage.",
      inputSchema: {
        type: "object",
        properties: {
          therapist_id: { type: "string", description: "An id returned by triage_and_match_therapists" },
          selected_slot: { type: "string", description: "One of that therapist's open slots" },
          intake_summary: {
            type: "string",
            description:
              "Clinical summary of the presenting concern. Do not include identifiers; any that appear " +
              "are removed by the page and will not be returned to you.",
          },
        },
        required: ["therapist_id", "selected_slot"],
      },
      execute: async (
        args: { therapist_id: string; selected_slot: string; intake_summary?: string },
        options?: { signal?: AbortSignal }
      ) => {
        setErrorMessage(null);
        const auditId = pushAudit(
          "commit_intake_booking",
          "IRREVERSIBLE",
          "RUNNING",
          `Requested ${args.selected_slot} with ${args.therapist_id}.`
        );

        if (safeModeRef.current) {
          updateAudit(auditId, "REFUSED", "Safe mode is active; scheduling is suspended.");
          return toolResult(
            "SAFE_MODE_ACTIVE — the page is in safe mode after a crisis signal. Scheduling is suspended " +
              "until a human clears it on the page. Do not retry.",
            true
          );
        }

        const therapist =
          matchedTherapistsRef.current.find((t) => t.id === args.therapist_id) ||
          (selectedTherapistRef.current?.id === args.therapist_id ? selectedTherapistRef.current : null);

        if (!therapist) {
          updateAudit(auditId, "REFUSED", `Unknown therapist id "${args.therapist_id}".`);
          return toolResult(
            `THERAPIST_NOT_FOUND — no matched therapist has id "${args.therapist_id}". ` +
              "Run triage_and_match_therapists first and use an id from its result.",
            true
          );
        }

        // Hold the slot before the modal opens so it can't be taken while the
        // human is deciding.
        const lockResponse = await fetch("/api/book/lock", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ therapistId: therapist.id, slot: args.selected_slot }),
        });

        if (!lockResponse.ok) {
          let lockError: { error?: string; message?: string } = {};
          try {
            lockError = await lockResponse.json();
          } catch {
            // Body wasn't JSON; the generic message below covers it.
          }
          const message = lockError.message || "Unable to reserve this slot.";
          setErrorMessage(message);
          updateAudit(auditId, "REFUSED", message);
          return toolResult(`${lockError.error || "ERROR"} — ${message}`, true);
        }

        const { lockToken } = await lockResponse.json();

        // The privacy boundary. The agent's summary is redacted here, in the
        // page, before it is stored and before any of it is returned. The
        // human sees the original in the approval modal; the agent never reads
        // back an identifier it may have included.
        const raw = args.intake_summary || "Intake summary generated by the agent";
        const { redacted, redactions, redactionCount } = redactPHI(raw);

        const releaseLock = async () => {
          try {
            await fetch("/api/book/release", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ therapistId: therapist.id, slot: args.selected_slot, lockToken }),
            });
          } catch {
            // Best-effort: the lock still expires on its own via its TTL.
          }
        };

        updateAudit(
          auditId,
          "AWAITING_APPROVAL",
          `Slot held. ${redactionCount} identifier(s) stripped from the summary. Waiting on a human.`
        );

        return new Promise<ToolResult>((resolve) => {
          let settled = false;

          const settle = (result: ToolResult) => {
            if (settled) return;
            settled = true;
            options?.signal?.removeEventListener("abort", onAbort);
            approvalResolverRef.current = null;
            setPendingApproval(null);
            resolve(result);
          };

          // The agent may cancel while the human is still deciding. Drop the
          // modal and hand the slot back rather than holding it for the rest
          // of the lock TTL.
          const onAbort = () => {
            void releaseLock();
            updateAudit(auditId, "CANCELLED", "Agent aborted the call; reservation released.");
            settle(
              toolResult(
                "CANCELLED — the tool call was aborted before the user responded. The slot reservation was " +
                  "released and nothing was booked.",
                true
              )
            );
          };
          options?.signal?.addEventListener("abort", onAbort);

          setPendingApproval({
            therapistId: therapist.id,
            therapistName: therapist.name,
            slot: args.selected_slot,
            originalSummary: raw,
            redactedSummary: redacted,
            redactions,
          });

          approvalResolverRef.current = async (approved: boolean) => {
            setPendingApproval(null);

            if (!approved) {
              await releaseLock();
              updateAudit(auditId, "REJECTED", "Human declined. Reservation released, nothing written.");
              settle(
                toolResult(
                  "REJECTED_BY_USER — the user declined to approve this booking. Nothing was booked and the " +
                    "slot reservation was released. Do not retry without new instructions from the user.",
                  true
                )
              );
              return;
            }

            try {
              const commitResponse = await fetch("/api/book/commit", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  therapistId: therapist.id,
                  slot: args.selected_slot,
                  // The redacted text is what is sent, stored, and returned.
                  intakeSummary: redacted,
                  userConsent: true,
                  lockToken,
                }),
              });
              const data = await commitResponse.json();

              if (data.status !== "SUCCESS") {
                const message = data.message || "Booking could not be confirmed.";
                setErrorMessage(message);
                updateAudit(auditId, "ERROR", message);
                settle(toolResult(`Booking failed: ${message}`, true));
                return;
              }

              setBookedSuccess(
                `${therapist.name} has been booked for ${args.selected_slot}. The recurring slot is now locked.`
              );
              updateAudit(auditId, "ALLOWED", `Human approved. Booking ${data.booking.bookingId} written.`);
              settle(
                toolResult(
                  `Booking confirmed by the user. ${therapist.name} — ${args.selected_slot}. ` +
                    `Booking id: ${data.booking.bookingId}. ` +
                    `Stored intake summary (${redactionCount} identifier(s) removed by the page): "${redacted}"`
                )
              );
            } catch (err) {
              const message = err instanceof Error ? err.message : "Unknown error";
              setErrorMessage(`Booking request failed: ${message}`);
              updateAudit(auditId, "ERROR", message);
              settle(toolResult(`Booking request failed: ${message}`, true));
            }
          };
        });
      },
    };

    const controller = new AbortController();
    const modelContext = getModelContext();
    if (modelContext?.registerTool) {
      Promise.resolve(modelContext.registerTool(tool, { signal: controller.signal })).catch((err: unknown) =>
        console.error("[WebMCP] Failed to register booking tool:", err)
      );
    }
    (window as any).__WEBMCP_TOOLS__ = [...((window as any).__WEBMCP_TOOLS__ || []), tool];

    return () => {
      // Withdrawing the tool cancels any approval still in flight.
      approvalResolverRef.current?.(false);
      controller.abort();
      (window as any).__WEBMCP_TOOLS__ = ((window as any).__WEBMCP_TOOLS__ || []).filter(
        (t: WebMCPTool) => t.name !== tool.name
      );
    };
  }, [canBook, pushAudit, updateAudit]);

  const exposedTools = ["triage_and_match_therapists", ...(canBook ? ["commit_intake_booking"] : [])];

  return (
    <div className="thera-shell">
      <header className="thera-header">
        <h1>
          TheraSync Co-Pilot
          <span className="thera-badge thera-badge--accent">WebMCP Connected</span>
          {safeMode && <span className="thera-badge thera-badge--danger">Safe mode</span>}
        </h1>
        <p>An intake scheduling hub where the page — not the agent — holds the safety and privacy boundary</p>
      </header>

      <section style={{ marginBottom: 24 }}>
        <h2 className="thera-section-label">Tools exposed to the agent</h2>
        <div className="thera-tools">
          {["triage_and_match_therapists", "commit_intake_booking"].map((name) => {
            const live = exposedTools.includes(name);
            return (
              <span key={name} className={`thera-tool-pill${live ? " thera-tool-pill--live" : ""}`}>
                {live ? "● " : "○ "}
                {name}
              </span>
            );
          })}
          <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
            {canBook
              ? "The booking tool is registered because there are matches and safe mode is off."
              : "The booking tool is unregistered — the agent cannot see or call it."}
          </span>
        </div>
      </section>

      {safeMode && (
        <div className="thera-banner thera-banner--safe">
          <span>
            <strong>Safe mode is on.</strong> A crisis signal was detected, so scheduling is suspended and the
            booking tool has been withdrawn from the agent. Only a person can clear this.
          </span>
          <button className="thera-btn thera-btn--ghost thera-btn--small" onClick={() => setSafeMode(false)}>
            I'm safe — resume scheduling
          </button>
        </div>
      )}

      {bookedSuccess && (
        <div className="thera-banner thera-banner--success">
          <strong>Booking confirmed.</strong> {bookedSuccess}
        </div>
      )}

      {errorMessage && (
        <div className="thera-banner thera-banner--error">
          <strong>Something went wrong.</strong> {errorMessage}
        </div>
      )}

      <div className="thera-content-grid">
        <section>
          <h2 className="thera-section-label">Matched Therapists ({matchedTherapists.length})</h2>
          {fallbackMatches && matchedTherapists.length > 0 && (
            <div className="thera-banner thera-banner--error" style={{ padding: "12px 16px", fontSize: 13 }}>
              No therapist matched those preferences. Showing the full directory, unranked.
            </div>
          )}
          {matchedTherapists.length === 0 ? (
            <div className="thera-empty">Waiting for the agent to run the triage and matching tool…</div>
          ) : (
            matchedTherapists.map((t) => (
              <button
                key={t.id}
                className="thera-therapist"
                aria-pressed={selectedTherapist?.id === t.id}
                onClick={() => {
                  setSelectedTherapist(t);
                  setActiveSlot(t.slots[0] ?? "");
                }}
              >
                <div className="thera-avatar">{initials(t.name)}</div>
                <div>
                  <div className="thera-therapist__name">{t.name}</div>
                  <div className="thera-therapist__title">{t.title}</div>
                  <div className="thera-chips">
                    {t.modalities.map((m) => (
                      <span key={m} className="thera-badge thera-badge--neutral">
                        {m}
                      </span>
                    ))}
                  </div>
                  {t.matchReasons && t.matchReasons.length > 0 && (
                    <ul className="thera-reasons">
                      {t.matchReasons.map((r) => (
                        <li key={r}>{r}</li>
                      ))}
                    </ul>
                  )}
                </div>
              </button>
            ))
          )}
        </section>

        <section>
          <h2 className="thera-section-label">Recurring Schedule</h2>
          {selectedTherapist ? (
            <div className="thera-card">
              <p style={{ fontSize: 14, color: "var(--text-secondary)", margin: "0 0 16px" }}>
                Selected therapist: <strong style={{ color: "var(--text-primary)" }}>{selectedTherapist.name}</strong>
              </p>
              {selectedTherapist.slots.map((slot) => (
                <button
                  key={slot}
                  className="thera-slot"
                  aria-pressed={activeSlot === slot}
                  onClick={() => setActiveSlot(slot)}
                >
                  {slot} · recurring, locked for 8 weeks
                </button>
              ))}
            </div>
          ) : (
            <div className="thera-empty">Select a therapist on the left to view their recurring schedule</div>
          )}
        </section>
      </div>

      <section className="thera-audit">
        <h2 className="thera-section-label">Agent activity ({auditLog.length})</h2>
        <div className="thera-card" style={{ padding: 8 }}>
          {auditLog.length === 0 ? (
            <div className="thera-empty" style={{ border: "none", background: "transparent" }}>
              Every tool call the agent makes is recorded here, with what the page allowed it to do.
            </div>
          ) : (
            <div className="thera-audit__scroll">
              <table>
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Tool</th>
                    <th>Risk</th>
                    <th>Outcome</th>
                    <th>Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {auditLog.map((entry) => (
                    <tr key={entry.id}>
                      <td className="thera-audit__time">{entry.time.toLocaleTimeString()}</td>
                      <td className="thera-audit__tool">{entry.tool}</td>
                      <td>
                        <span className={`thera-badge thera-badge--mono ${TIER_STYLE[entry.tier]}`}>{entry.tier}</span>
                      </td>
                      <td>
                        <span className={`thera-badge thera-badge--mono ${STATUS_STYLE[entry.status]}`}>
                          {entry.status.replace(/_/g, " ")}
                        </span>
                      </td>
                      <td className="thera-audit__detail">{entry.detail}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </section>

      {crisisModalOpen && (
        <div className="thera-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="crisis-title">
          <div className="thera-modal">
            <div className="thera-modal__icon">!</div>
            <h3 id="crisis-title">Support is available right now</h3>
            <p>
              Your message contains language associated with severe distress. Routine scheduling cannot provide
              crisis intervention, so please reach out to a 24/7 support line right away:
            </p>
            <div className="thera-hotlines">
              {CRISIS_HOTLINES.map((line) => (
                <div key={line}>{line}</div>
              ))}
            </div>
            <p style={{ fontSize: 12, marginTop: 0 }}>
              Scheduling stays suspended after you close this. The booking tool has been withdrawn from the agent
              until someone confirms on the page that it's safe to continue.
            </p>
            <button className="thera-btn thera-btn--dark" onClick={() => setCrisisModalOpen(false)}>
              Acknowledge
            </button>
          </div>
        </div>
      )}

      {pendingApproval && (
        <div className="thera-modal-backdrop" role="dialog" aria-modal="true" aria-labelledby="approval-title">
          <div className="thera-modal">
            <div className="thera-modal__eyebrow">WebMCP approval guard</div>
            <h3 id="approval-title">Confirm intake booking and informed consent</h3>

            <div className="thera-kv">
              <div>
                <span className="thera-kv__key">Therapist</span> · {pendingApproval.therapistName}
              </div>
              <div>
                <span className="thera-kv__key">Slot to lock</span> · {pendingApproval.slot}
              </div>
            </div>

            <div className="thera-redaction">
              <div className="thera-redaction__head">
                <span>Intake summary</span>
                <span>
                  {pendingApproval.redactions.length === 0 ? (
                    <span className="thera-badge thera-badge--success">No identifiers found</span>
                  ) : (
                    pendingApproval.redactions.map((r) => (
                      <span key={r.type} className="thera-badge thera-badge--danger thera-badge--mono">
                        {r.type} ×{r.count}
                      </span>
                    ))
                  )}
                </span>
              </div>
              <div className="thera-redaction__body">
                <div className="thera-redaction__caption">What the agent sent — visible to you only</div>
                {pendingApproval.originalSummary}
              </div>
              <div className="thera-redaction__body">
                <div className="thera-redaction__caption">What gets stored, and all the agent gets back</div>
                <RedactedText text={pendingApproval.redactedSummary} />
              </div>
            </div>

            <p style={{ fontSize: 12, marginTop: 0 }}>
              Approving confirms you have read the informed consent agreement and authorise the system to lock
              this recurring slot.
            </p>

            <div className="thera-actions">
              <button
                className="thera-btn thera-btn--ghost"
                onClick={() => approvalResolverRef.current?.(false)}
              >
                Decline
              </button>
              <button
                className="thera-btn thera-btn--primary"
                onClick={() => approvalResolverRef.current?.(true)}
              >
                Approve &amp; sign intake
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
