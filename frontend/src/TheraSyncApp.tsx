import React, { useEffect, useRef, useState } from "react";
import { Therapist, BookingIntent, ToolResult, WebMCPTool } from "./types";

// Client-side crisis screening. This mirrors the backend's screening so the
// UI can react immediately, but the backend re-checks every request as the
// authoritative safety net (the frontend check can always be bypassed).
const CRISIS_KEYWORDS = [
  "suicide",
  "suicidal",
  "kill myself",
  "want to die",
  "end my life",
  "self-harm",
  "hurt myself",
  "no reason to live",
];

const CRISIS_HOTLINES = [
  "988 Suicide & Crisis Lifeline (call or text 988)",
  "Emergency services: 911",
  "Crisis Text Line: text HOME to 741741",
];

// A small Apple-inspired token set: soft neutrals, a single blue accent,
// generous rounding, and shadow-led depth instead of heavy borders.
const theme = {
  bg: "#f5f5f7",
  surface: "#ffffff",
  surfaceMuted: "#fbfbfd",
  border: "rgba(0, 0, 0, 0.08)",
  textPrimary: "#1d1d1f",
  textSecondary: "#6e6e73",
  accent: "#0071e3",
  // A darker variant for accent-colored *text*: #0071e3 on accentSoft (or
  // white) only reaches ~4.15-4.70:1, below the 4.5:1 WCAG AA minimum for
  // normal text. accentText keeps a clear safety margin (6.2:1 / 7.0:1)
  // wherever accent color is used as a foreground rather than a fill.
  accentText: "#0056b3",
  accentSoft: "#e8f2ff",
  danger: "#ff3b30",
  dangerSoft: "#fff1f0",
  success: "#1e7a3d",
  successSoft: "#e9f9ee",
  shadowSm: "0 1px 2px rgba(0,0,0,0.04), 0 2px 8px rgba(0,0,0,0.04)",
  shadowMd: "0 2px 6px rgba(0,0,0,0.06), 0 8px 24px rgba(0,0,0,0.08)",
  shadowLg: "0 24px 60px rgba(0,0,0,0.28)",
  radiusSm: 10,
  radiusMd: 14,
  radiusLg: 20,
  radiusPill: 980,
  fontFamily:
    '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
};

/**
 * The spec moved `modelContext` from Navigator to Document. `navigator.modelContext`
 * survives only as a deprecated alias (Chrome 150 deprecates it), so prefer
 * `document.modelContext` and fall back to the alias for older builds.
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
 * agent can read back — returning a bare JSON object leaves the host with a
 * malformed result. `isError` marks calls that did not do what was asked,
 * including deliberate refusals like a crisis interception or a declined
 * approval, so the agent doesn't proceed as though the action succeeded.
 */
function toolResult(text: string, isError = false): ToolResult {
  return { content: [{ type: "text", text }], isError };
}

function initials(name: string): string {
  return name
    .replace(/[,.].*$/, "")
    .trim()
    .split(/\s+/)
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

export default function TheraSyncApp() {
  const [matchedTherapists, setMatchedTherapists] = useState<Therapist[]>([]);
  const [selectedTherapist, setSelectedTherapist] = useState<Therapist | null>(null);
  const [activeSlot, setActiveSlot] = useState<string>("");

  const [crisisDetected, setCrisisDetected] = useState<boolean>(false);
  const [pendingApproval, setPendingApproval] = useState<BookingIntent | null>(null);
  const [bookedSuccess, setBookedSuccess] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Resolver for the promise the WebMCP tool handler is awaiting while the
  // human approval modal is open.
  const approvalResolverRef = useRef<((approved: boolean) => void) | null>(null);

  // Tools are registered once, on mount, and torn down via AbortSignal on
  // unmount. Their handlers therefore read live state through refs rather than
  // closing over it: re-registering on every state change would leave ghost
  // tools registered under the same names.
  const matchedTherapistsRef = useRef<Therapist[]>(matchedTherapists);
  const selectedTherapistRef = useRef<Therapist | null>(selectedTherapist);

  useEffect(() => {
    matchedTherapistsRef.current = matchedTherapists;
  }, [matchedTherapists]);

  useEffect(() => {
    selectedTherapistRef.current = selectedTherapist;
  }, [selectedTherapist]);

  useEffect(() => {
    const tools: WebMCPTool[] = [
      {
        name: "triage_and_match_therapists",
        description:
          "Assess a client's stated concerns, run crisis safety screening, and retrieve matching therapists.",
        inputSchema: {
          type: "object",
          properties: {
            raw_narrative: { type: "string", description: "The client's own description of what they're struggling with" },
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

          const normalized = (args.raw_narrative || "").toLowerCase();
          if (CRISIS_KEYWORDS.some((kw) => normalized.includes(kw))) {
            setCrisisDetected(true);
            return toolResult(
              "CRISIS_INTERCEPTED — the narrative contains crisis language. The safety circuit breaker has " +
                "fired and crisis hotlines are now shown to the user; routine scheduling is paused and no " +
                "booking may be attempted. Direct the user to: " +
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
              setCrisisDetected(true);
              return toolResult(
                "CRISIS_INTERCEPTED — the backend safety screen refused this request. Routine scheduling is " +
                  "paused and no booking may be attempted. Direct the user to: " +
                  (data.crisisHotlines || CRISIS_HOTLINES).join("; "),
                true
              );
            }

            if (data.status !== "SUCCESS") {
              const message = data.message || "Triage request failed.";
              setErrorMessage(message);
              return toolResult(`Triage failed: ${message}`, true);
            }

            const matches: Therapist[] = data.matches || [];
            setMatchedTherapists(matches);
            if (matches.length > 0) {
              setSelectedTherapist(matches[0]);
              setActiveSlot(matches[0].slots[0] ?? "");
            }

            if (matches.length === 0) {
              return toolResult("No therapists matched those criteria. Try relaxing the modality or focus areas.");
            }

            return toolResult(
              `Matched ${matches.length} therapist(s) and updated the on-page list:\n` +
                matches
                  .map(
                    (t) =>
                      `- ${t.name} (therapist_id: ${t.id}) — ${t.title}; ` +
                      `modalities: ${t.modalities.join(", ")}; open slots: ${t.slots.join(", ")}`
                  )
                  .join("\n")
            );
          } catch (err) {
            const message = err instanceof Error ? err.message : "Unknown error";
            setErrorMessage(`Triage request failed: ${message}`);
            return toolResult(`Triage request failed: ${message}`, true);
          }
        },
      },
      {
        name: "commit_intake_booking",
        description:
          "Lock a recurring intake slot and record informed consent. This action has legal and financial consequences and must be explicitly confirmed by a human.",
        inputSchema: {
          type: "object",
          properties: {
            therapist_id: { type: "string" },
            selected_slot: { type: "string" },
            intake_summary: { type: "string", description: "De-identified summary of the intake concern" },
          },
          required: ["therapist_id", "selected_slot"],
        },
        execute: async (
          args: { therapist_id: string; selected_slot: string; intake_summary?: string },
          options?: { signal?: AbortSignal }
        ) => {
          setErrorMessage(null);

          const therapist =
            matchedTherapistsRef.current.find((t) => t.id === args.therapist_id) ||
            (selectedTherapistRef.current?.id === args.therapist_id ? selectedTherapistRef.current : null);

          if (!therapist) {
            return toolResult(
              `THERAPIST_NOT_FOUND — no matched therapist has id "${args.therapist_id}". ` +
                "Run triage_and_match_therapists first and use an id from its result.",
              true
            );
          }

          // Hold the slot before showing the approval modal so it can't be
          // taken by another request while the human is deciding.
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
              // Response body wasn't JSON; fall back to the generic message below.
            }
            const message = lockError.message || "Unable to reserve this slot.";
            setErrorMessage(message);
            return toolResult(`${lockError.error || "ERROR"} — ${message}`, true);
          }

          const { lockToken } = await lockResponse.json();
          const intakeSummary = args.intake_summary || "Intake summary generated by the agent";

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

            // The agent may cancel the call while the human is still deciding.
            // Drop the modal and hand the slot back rather than holding it for
            // the remainder of the lock TTL.
            const onAbort = () => {
              void releaseLock();
              settle(
                toolResult(
                  "CANCELLED — the tool call was aborted before the user responded. " +
                    "The slot reservation was released and nothing was booked.",
                  true
                )
              );
            };
            options?.signal?.addEventListener("abort", onAbort);

            setPendingApproval({
              therapistId: therapist.id,
              therapistName: therapist.name,
              slot: args.selected_slot,
              intakeSummary,
            });

            approvalResolverRef.current = async (approved: boolean) => {
              setPendingApproval(null);

              if (!approved) {
                await releaseLock();
                settle(
                  toolResult(
                    "REJECTED_BY_USER — the user declined to approve this booking. Nothing was booked and " +
                      "the slot reservation was released. Do not retry without new instructions from the user.",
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
                    intakeSummary,
                    userConsent: true,
                    lockToken,
                  }),
                });
                const data = await commitResponse.json();

                if (data.status !== "SUCCESS") {
                  const message = data.message || "Booking could not be confirmed.";
                  setErrorMessage(message);
                  settle(toolResult(`Booking failed: ${message}`, true));
                  return;
                }

                setBookedSuccess(
                  `${therapist.name} has been booked for ${args.selected_slot}. The recurring slot is now locked.`
                );
                settle(
                  toolResult(
                    `Booking confirmed by the user. ${therapist.name} — ${args.selected_slot}. ` +
                      `Booking id: ${data.booking.bookingId}.`
                  )
                );
              } catch (err) {
                const message = err instanceof Error ? err.message : "Unknown error";
                setErrorMessage(`Booking request failed: ${message}`);
                settle(toolResult(`Booking request failed: ${message}`, true));
              }
            };
          });
        },
      },
    ];

    // Fallback registry: consumed by any host that reads this conventional
    // global directly, and useful for poking at the tools from a console.
    if (typeof window !== "undefined") {
      (window as any).__WEBMCP_TOOLS__ = tools;
    }

    // One controller for the whole registration cycle: aborting it on unmount
    // unregisters every tool, which is the only cleanup path the spec defines.
    const controller = new AbortController();
    const modelContext = getModelContext();

    if (modelContext && typeof modelContext.registerTool === "function") {
      Promise.all(tools.map((tool) => modelContext.registerTool(tool, { signal: controller.signal })))
        .then(() => console.log("[WebMCP] Tools registered:", tools.map((t) => t.name)))
        .catch((err) => console.error("[WebMCP] Tool registration failed:", err));
    } else {
      console.warn(
        "[WebMCP] No modelContext on this page. Tools are exposed on window.__WEBMCP_TOOLS__ only. " +
          "Enable the WebMCP flag in a supporting browser, or load a WebMCP polyfill."
      );
    }

    return () => controller.abort();
  }, []);

  return (
    <div
      style={{
        maxWidth: 1080,
        margin: "0 auto",
        padding: "40px 24px 64px",
        color: theme.textPrimary,
        fontFamily: theme.fontFamily,
      }}
    >
      <header style={{ paddingBottom: 24, marginBottom: 32, borderBottom: `1px solid ${theme.border}` }}>
        <h1
          style={{
            fontSize: 28,
            fontWeight: 600,
            letterSpacing: "-0.02em",
            margin: 0,
            color: theme.textPrimary,
            display: "flex",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 10,
          }}
        >
          TheraSync Co-Pilot
          <span
            style={{
              fontSize: 12,
              fontWeight: 600,
              backgroundColor: theme.accentSoft,
              color: theme.accentText,
              padding: "4px 10px",
              borderRadius: theme.radiusPill,
            }}
          >
            WebMCP Connected
          </span>
        </h1>
        <p style={{ margin: "8px 0 0", color: theme.textSecondary, fontSize: 15 }}>
          A clinical-triage-aware intake scheduling hub built on the WebMCP contract
        </p>
      </header>

      {bookedSuccess && (
        <div
          style={{
            backgroundColor: theme.successSoft,
            color: theme.success,
            padding: "16px 20px",
            borderRadius: theme.radiusMd,
            marginBottom: 24,
            fontSize: 14,
            lineHeight: 1.5,
          }}
        >
          <strong>Booking confirmed.</strong> {bookedSuccess}
        </div>
      )}

      {errorMessage && (
        <div
          style={{
            backgroundColor: theme.dangerSoft,
            color: "#c0271d",
            padding: "16px 20px",
            borderRadius: theme.radiusMd,
            marginBottom: 24,
            fontSize: 14,
            lineHeight: 1.5,
          }}
        >
          <strong>Something went wrong.</strong> {errorMessage}
        </div>
      )}

      <div className="thera-content-grid">
        <section>
          <h2
            style={{
              fontSize: 13,
              fontWeight: 600,
              textTransform: "uppercase",
              letterSpacing: "0.04em",
              color: theme.textSecondary,
              marginBottom: 14,
            }}
          >
            Matched Therapists ({matchedTherapists.length})
          </h2>
          {matchedTherapists.length === 0 ? (
            <div
              style={{
                padding: 40,
                borderRadius: theme.radiusLg,
                border: `1px solid ${theme.border}`,
                backgroundColor: theme.surfaceMuted,
                textAlign: "center",
                color: theme.textSecondary,
                fontSize: 14,
              }}
            >
              Waiting for the agent to run the triage and matching tool...
            </div>
          ) : (
            matchedTherapists.map((t) => {
              const isSelected = selectedTherapist?.id === t.id;
              return (
                <div
                  key={t.id}
                  onClick={() => {
                    setSelectedTherapist(t);
                    setActiveSlot(t.slots[0]);
                  }}
                  style={{
                    display: "flex",
                    gap: 16,
                    padding: 18,
                    borderRadius: theme.radiusLg,
                    border: isSelected ? `1.5px solid ${theme.accent}` : `1px solid ${theme.border}`,
                    backgroundColor: isSelected ? theme.accentSoft : theme.surface,
                    boxShadow: isSelected ? theme.shadowMd : theme.shadowSm,
                    marginBottom: 12,
                    cursor: "pointer",
                    transition: "box-shadow 0.2s ease, border-color 0.2s ease",
                  }}
                >
                  <div
                    style={{
                      width: 52,
                      height: 52,
                      borderRadius: "50%",
                      backgroundColor: theme.accent,
                      color: "#fff",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontWeight: 600,
                      fontSize: 17,
                      flexShrink: 0,
                    }}
                  >
                    {initials(t.name)}
                  </div>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 16, color: theme.textPrimary }}>{t.name}</div>
                    <div style={{ fontSize: 13, color: theme.textSecondary, marginBottom: 8 }}>{t.title}</div>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {t.modalities.map((m) => (
                        <span
                          key={m}
                          style={{
                            fontSize: 11,
                            fontWeight: 500,
                            backgroundColor: "rgba(0,0,0,0.05)",
                            color: theme.textSecondary,
                            padding: "3px 9px",
                            borderRadius: theme.radiusPill,
                          }}
                        >
                          {m}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </section>

        <section>
          <h2
            style={{
              fontSize: 13,
              fontWeight: 600,
              textTransform: "uppercase",
              letterSpacing: "0.04em",
              color: theme.textSecondary,
              marginBottom: 14,
            }}
          >
            Recurring Schedule
          </h2>
          {selectedTherapist ? (
            <div
              style={{
                border: `1px solid ${theme.border}`,
                borderRadius: theme.radiusLg,
                padding: 20,
                backgroundColor: theme.surface,
                boxShadow: theme.shadowSm,
              }}
            >
              <p style={{ fontSize: 14, color: theme.textSecondary, marginTop: 0, marginBottom: 16 }}>
                Selected therapist: <strong style={{ color: theme.textPrimary }}>{selectedTherapist.name}</strong>
              </p>
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {selectedTherapist.slots.map((slot) => {
                  const isActive = activeSlot === slot;
                  return (
                    <button
                      key={slot}
                      onClick={() => setActiveSlot(slot)}
                      style={{
                        padding: "14px 16px",
                        textAlign: "left",
                        borderRadius: theme.radiusMd,
                        border: isActive ? `1.5px solid ${theme.accent}` : `1px solid ${theme.border}`,
                        backgroundColor: isActive ? theme.accentSoft : theme.surface,
                        color: isActive ? theme.accentText : theme.textPrimary,
                        cursor: "pointer",
                        fontFamily: theme.fontFamily,
                        fontSize: 14,
                        fontWeight: isActive ? 600 : 400,
                        transition: "all 0.15s ease",
                      }}
                    >
                      {slot} · recurring, locked for 8 weeks
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <div
              style={{
                padding: 40,
                borderRadius: theme.radiusLg,
                border: `1px solid ${theme.border}`,
                backgroundColor: theme.surfaceMuted,
                textAlign: "center",
                color: theme.textSecondary,
                fontSize: 14,
              }}
            >
              Select a therapist on the left to view their recurring schedule
            </div>
          )}
        </section>
      </div>

      {crisisDetected && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            backgroundColor: "rgba(0,0,0,0.4)",
            backdropFilter: "blur(12px)",
            WebkitBackdropFilter: "blur(12px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 100,
          }}
        >
          <div
            style={{
              backgroundColor: theme.surface,
              borderRadius: theme.radiusLg,
              padding: 32,
              maxWidth: 480,
              width: "90%",
              boxShadow: theme.shadowLg,
              fontFamily: theme.fontFamily,
            }}
          >
            <div
              style={{
                width: 44,
                height: 44,
                borderRadius: "50%",
                backgroundColor: theme.dangerSoft,
                color: theme.danger,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: 22,
                fontWeight: 700,
                marginBottom: 16,
              }}
            >
              !
            </div>
            <h3 style={{ color: theme.textPrimary, marginTop: 0, marginBottom: 8, fontSize: 19, fontWeight: 600 }}>
              Support is available right now
            </h3>
            <p style={{ color: theme.textSecondary, fontSize: 14, lineHeight: 1.6, marginBottom: 20 }}>
              Your message contains language associated with severe distress or crisis. Routine scheduling cannot
              provide immediate crisis intervention, so please reach out to a 24/7 support line right away:
            </p>
            <div
              style={{
                backgroundColor: theme.dangerSoft,
                padding: 16,
                borderRadius: theme.radiusMd,
                marginBottom: 24,
                fontSize: 14,
                fontWeight: 600,
                color: "#c0271d",
                lineHeight: 1.8,
              }}
            >
              {CRISIS_HOTLINES.map((line) => (
                <div key={line}>{line}</div>
              ))}
            </div>
            <button
              onClick={() => setCrisisDetected(false)}
              style={{
                width: "100%",
                padding: "13px 0",
                backgroundColor: theme.textPrimary,
                color: "#fff",
                border: "none",
                borderRadius: theme.radiusMd,
                cursor: "pointer",
                fontFamily: theme.fontFamily,
                fontSize: 15,
                fontWeight: 600,
              }}
            >
              Acknowledge and return to safe mode
            </button>
          </div>
        </div>
      )}

      {pendingApproval && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            backgroundColor: "rgba(0,0,0,0.4)",
            backdropFilter: "blur(12px)",
            WebkitBackdropFilter: "blur(12px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 100,
          }}
        >
          <div
            style={{
              backgroundColor: theme.surface,
              borderRadius: theme.radiusLg,
              padding: 32,
              maxWidth: 460,
              width: "90%",
              boxShadow: theme.shadowLg,
              fontFamily: theme.fontFamily,
            }}
          >
            <div
              style={{
                fontSize: 12,
                textTransform: "uppercase",
                letterSpacing: "0.06em",
                color: theme.accentText,
                fontWeight: 700,
                marginBottom: 6,
              }}
            >
              WebMCP Approval Guard
            </div>
            <h3 style={{ marginTop: 0, marginBottom: 18, fontSize: 19, fontWeight: 600, color: theme.textPrimary }}>
              Confirm intake booking and informed consent
            </h3>

            <div
              style={{
                backgroundColor: theme.surfaceMuted,
                padding: 16,
                borderRadius: theme.radiusMd,
                fontSize: 13,
                marginBottom: 18,
                border: `1px solid ${theme.border}`,
                lineHeight: 1.7,
                color: theme.textPrimary,
              }}
            >
              <div>
                <span style={{ color: theme.textSecondary }}>Therapist</span> · {pendingApproval.therapistName}
              </div>
              <div>
                <span style={{ color: theme.textSecondary }}>Slot to lock</span> · {pendingApproval.slot}
              </div>
              <div>
                <span style={{ color: theme.textSecondary }}>Intake summary</span> · {pendingApproval.intakeSummary}
              </div>
            </div>

            <p style={{ fontSize: 12, color: theme.textSecondary, lineHeight: 1.6, marginBottom: 24 }}>
              Clicking "Approve & sign" confirms you have read the informed consent agreement and authorize the
              system to lock this recurring slot.
            </p>

            <div style={{ display: "flex", gap: 12 }}>
              <button
                onClick={() => approvalResolverRef.current?.(false)}
                style={{
                  flex: 1,
                  padding: "13px 0",
                  backgroundColor: theme.surfaceMuted,
                  color: theme.textPrimary,
                  border: `1px solid ${theme.border}`,
                  borderRadius: theme.radiusMd,
                  cursor: "pointer",
                  fontFamily: theme.fontFamily,
                  fontSize: 15,
                  fontWeight: 500,
                }}
              >
                Decline
              </button>
              <button
                onClick={() => approvalResolverRef.current?.(true)}
                style={{
                  flex: 2,
                  padding: "13px 0",
                  backgroundColor: theme.accent,
                  color: "#ffffff",
                  border: "none",
                  borderRadius: theme.radiusMd,
                  fontWeight: 600,
                  cursor: "pointer",
                  fontFamily: theme.fontFamily,
                  fontSize: 15,
                }}
              >
                Approve & sign intake
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
