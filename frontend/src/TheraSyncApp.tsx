import React, { useEffect, useRef, useState } from "react";
import { Therapist, BookingIntent, WebMCPTool } from "./types";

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

  useEffect(() => {
    const registerWebMCPTools = () => {
      const tools: WebMCPTool[] = [
        {
          name: "triage_and_match_therapists",
          description:
            "Assess a client's stated concerns, run crisis safety screening, and retrieve matching therapists.",
          input_schema: {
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
          handler: async (args: { raw_narrative: string; focus_areas?: string[]; preferred_modality?: string }) => {
            setErrorMessage(null);

            const normalized = (args.raw_narrative || "").toLowerCase();
            if (CRISIS_KEYWORDS.some((kw) => normalized.includes(kw))) {
              setCrisisDetected(true);
              return {
                status: "CRISIS_INTERCEPTED",
                message:
                  "A crisis signal was detected. The safety circuit breaker has been triggered and emergency hotlines are now displayed; normal scheduling has been paused.",
              };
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
                return { status: "CRISIS_INTERCEPTED", hotlines: data.crisisHotlines };
              }

              if (data.status !== "SUCCESS") {
                const message = data.message || "Triage request failed.";
                setErrorMessage(message);
                return { status: "ERROR", message };
              }

              const matches: Therapist[] = data.matches || [];
              setMatchedTherapists(matches);
              if (matches.length > 0) {
                setSelectedTherapist(matches[0]);
                setActiveSlot(matches[0].slots[0]);
              }

              return {
                status: "SUCCESS",
                matched_count: matches.length,
                therapists: matches.map((t) => ({ id: t.id, name: t.name, slots: t.slots })),
              };
            } catch (err) {
              const message = err instanceof Error ? err.message : "Unknown error";
              setErrorMessage(`Triage request failed: ${message}`);
              return { status: "ERROR", message };
            }
          },
        },
        {
          name: "commit_intake_booking",
          description:
            "Lock a recurring intake slot and record informed consent. This action has legal and financial consequences and must be explicitly confirmed by a human.",
          input_schema: {
            type: "object",
            properties: {
              therapist_id: { type: "string" },
              selected_slot: { type: "string" },
              intake_summary: { type: "string", description: "De-identified summary of the intake concern" },
            },
            required: ["therapist_id", "selected_slot"],
          },
          handler: async (args: { therapist_id: string; selected_slot: string; intake_summary?: string }) => {
            setErrorMessage(null);

            const therapist =
              matchedTherapists.find((t) => t.id === args.therapist_id) ||
              (selectedTherapist?.id === args.therapist_id ? selectedTherapist : null);

            if (!therapist) {
              return { status: "ERROR", error_code: "THERAPIST_NOT_FOUND" };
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
              return { status: lockError.error || "ERROR", message };
            }

            const { lockToken } = await lockResponse.json();
            const intakeSummary = args.intake_summary || "Intake summary generated by the agent";

            return new Promise((resolve) => {
              setPendingApproval({
                therapistId: therapist.id,
                therapistName: therapist.name,
                slot: args.selected_slot,
                intakeSummary,
              });

              approvalResolverRef.current = async (approved: boolean) => {
                setPendingApproval(null);

                if (!approved) {
                  try {
                    await fetch("/api/book/release", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({ therapistId: therapist.id, slot: args.selected_slot, lockToken }),
                    });
                  } catch {
                    // Best-effort: the lock still expires on its own via its TTL.
                  }
                  resolve({ status: "REJECTED_BY_USER", message: "The user declined to approve this booking." });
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
                    setErrorMessage(data.message || "Booking could not be confirmed.");
                    resolve({ status: "ERROR", message: data.message });
                    return;
                  }

                  setBookedSuccess(
                    `${therapist.name} has been booked for ${args.selected_slot}. The recurring slot is now locked.`
                  );
                  resolve({ status: "SUCCESS", booking_id: data.booking.bookingId });
                } catch (err) {
                  const message = err instanceof Error ? err.message : "Unknown error";
                  setErrorMessage(`Booking request failed: ${message}`);
                  resolve({ status: "ERROR", message });
                }
              };
            });
          },
        },
      ];

      if (typeof window !== "undefined") {
        // Fallback registry: consumed by this demo's own UI and by any host
        // that reads this conventional global directly.
        (window as any).__WEBMCP_TOOLS__ = tools;

        // Progressive enhancement: the WebMCP browser API is still an
        // evolving proposal, and different hosts/origin trials have exposed
        // it under different shapes (a batch `registerTools`, the documented
        // `provideContext({ tools })`, or a per-tool `registerTool`). Every
        // one of these expects the browser API descriptor shape
        // (`inputSchema` + `execute`), not this app's internal tool shape
        // (`input_schema` + `handler`), so normalize once and reuse the
        // result for whichever entry point the host actually implements.
        const modelContext = (window.navigator as any).modelContext;
        if (modelContext) {
          const registeredTools = tools.map(({ name, description, input_schema, handler }) => ({
            name,
            description,
            inputSchema: input_schema,
            execute: handler,
          }));

          if (typeof modelContext.registerTools === "function") {
            modelContext.registerTools(registeredTools);
          } else if (typeof modelContext.provideContext === "function") {
            modelContext.provideContext({ tools: registeredTools });
          } else if (typeof modelContext.registerTool === "function") {
            registeredTools.forEach((tool) => modelContext.registerTool(tool));
          }
        }

        console.log(
          "[WebMCP] Tools registered:",
          tools.map((t) => t.name)
        );
      }
    };

    registerWebMCPTools();
    // Re-register whenever the matched therapist list changes, so the
    // booking tool handler always sees the latest matches.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [matchedTherapists, selectedTherapist]);

  return (
    <div style={{ maxWidth: 1080, margin: "0 auto", padding: 24, color: "#1f2937" }}>
      <header style={{ borderBottom: "1px solid #e5e7eb", paddingBottom: 16, marginBottom: 24 }}>
        <h1 style={{ fontSize: 24, fontWeight: 700, margin: 0, color: "#111827" }}>
          TheraSync Co-Pilot{" "}
          <span
            style={{
              fontSize: 12,
              backgroundColor: "#e0e7ff",
              color: "#4338ca",
              padding: "2px 8px",
              borderRadius: 12,
              marginLeft: 8,
            }}
          >
            WebMCP Connected
          </span>
        </h1>
        <p style={{ margin: "4px 0 0", color: "#6b7280", fontSize: 14 }}>
          A clinical-triage-aware intake scheduling hub built on the WebMCP contract
        </p>
      </header>

      {bookedSuccess && (
        <div
          style={{
            backgroundColor: "#ecfdf5",
            border: "1px solid #a7f3d0",
            color: "#065f46",
            padding: 16,
            borderRadius: 8,
            marginBottom: 24,
          }}
        >
          <strong>Booking confirmed:</strong> {bookedSuccess}
        </div>
      )}

      {errorMessage && (
        <div
          style={{
            backgroundColor: "#fef2f2",
            border: "1px solid #fecaca",
            color: "#991b1b",
            padding: 16,
            borderRadius: 8,
            marginBottom: 24,
          }}
        >
          <strong>Error:</strong> {errorMessage}
        </div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 24 }}>
        <section>
          <h2 style={{ fontSize: 16, fontWeight: 600, marginBottom: 12 }}>
            Matched Therapists ({matchedTherapists.length})
          </h2>
          {matchedTherapists.length === 0 ? (
            <div
              style={{
                padding: 32,
                border: "2px dashed #e5e7eb",
                borderRadius: 8,
                textAlign: "center",
                color: "#9ca3af",
              }}
            >
              Waiting for the agent to run the triage and matching tool...
            </div>
          ) : (
            matchedTherapists.map((t) => (
              <div
                key={t.id}
                onClick={() => {
                  setSelectedTherapist(t);
                  setActiveSlot(t.slots[0]);
                }}
                style={{
                  display: "flex",
                  gap: 16,
                  padding: 16,
                  borderRadius: 8,
                  border: selectedTherapist?.id === t.id ? "2px solid #6366f1" : "1px solid #e5e7eb",
                  backgroundColor: selectedTherapist?.id === t.id ? "#f5f3ff" : "#ffffff",
                  marginBottom: 12,
                  cursor: "pointer",
                  transition: "all 0.2s ease",
                }}
              >
                <div
                  style={{
                    width: 56,
                    height: 56,
                    borderRadius: "50%",
                    backgroundColor: "#6366f1",
                    color: "#fff",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    fontWeight: 700,
                    fontSize: 18,
                    flexShrink: 0,
                  }}
                >
                  {initials(t.name)}
                </div>
                <div>
                  <div style={{ fontWeight: 600, fontSize: 16 }}>{t.name}</div>
                  <div style={{ fontSize: 13, color: "#6b7280", marginBottom: 6 }}>{t.title}</div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {t.modalities.map((m) => (
                      <span
                        key={m}
                        style={{ fontSize: 11, backgroundColor: "#e5e7eb", padding: "2px 6px", borderRadius: 4 }}
                      >
                        {m}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            ))
          )}
        </section>

        <section>
          <h2 style={{ fontSize: 16, fontWeight: 600, marginBottom: 12 }}>Recurring Schedule</h2>
          {selectedTherapist ? (
            <div style={{ border: "1px solid #e5e7eb", borderRadius: 8, padding: 16, backgroundColor: "#fafafa" }}>
              <p style={{ fontSize: 14, color: "#4b5563", marginTop: 0 }}>
                Selected therapist: <strong>{selectedTherapist.name}</strong>
              </p>
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {selectedTherapist.slots.map((slot) => (
                  <button
                    key={slot}
                    onClick={() => setActiveSlot(slot)}
                    style={{
                      padding: "12px 16px",
                      textAlign: "left",
                      borderRadius: 6,
                      border: activeSlot === slot ? "2px solid #6366f1" : "1px solid #d1d5db",
                      backgroundColor: activeSlot === slot ? "#e0e7ff" : "#ffffff",
                      cursor: "pointer",
                      fontWeight: activeSlot === slot ? 600 : 400,
                    }}
                  >
                    {slot} (recurring, locked for 8 weeks)
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div
              style={{
                padding: 32,
                border: "1px dashed #e5e7eb",
                borderRadius: 8,
                textAlign: "center",
                color: "#9ca3af",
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
            backgroundColor: "rgba(0,0,0,0.6)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 100,
          }}
        >
          <div
            style={{
              backgroundColor: "#ffffff",
              borderRadius: 12,
              padding: 24,
              maxWidth: 500,
              width: "90%",
              borderTop: "6px solid #ef4444",
            }}
          >
            <h3 style={{ color: "#b91c1c", marginTop: 0, fontSize: 18 }}>Safety alert: support is available now</h3>
            <p style={{ color: "#374151", fontSize: 14, lineHeight: 1.6 }}>
              Your message contains language associated with severe distress or crisis. Routine scheduling cannot
              provide immediate crisis intervention, so please reach out to a 24/7 support line right away:
            </p>
            <div
              style={{
                backgroundColor: "#fef2f2",
                padding: 12,
                borderRadius: 6,
                margin: "16px 0",
                fontSize: 15,
                fontWeight: 600,
                color: "#991b1b",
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
                padding: "10px 0",
                backgroundColor: "#374151",
                color: "#fff",
                border: "none",
                borderRadius: 6,
                cursor: "pointer",
                fontWeight: 500,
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
            backgroundColor: "rgba(0,0,0,0.6)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 100,
          }}
        >
          <div
            style={{
              backgroundColor: "#ffffff",
              borderRadius: 12,
              padding: 24,
              maxWidth: 480,
              width: "90%",
              boxShadow: "0 20px 25px -5px rgba(0,0,0,0.2)",
            }}
          >
            <div style={{ fontSize: 12, textTransform: "uppercase", letterSpacing: "0.05em", color: "#6366f1", fontWeight: 700 }}>
              WebMCP Approval Guard
            </div>
            <h3 style={{ marginTop: 4, marginBottom: 16, fontSize: 18 }}>Confirm intake booking and informed consent</h3>

            <div
              style={{
                backgroundColor: "#f9fafb",
                padding: 14,
                borderRadius: 8,
                fontSize: 13,
                marginBottom: 16,
                border: "1px solid #e5e7eb",
              }}
            >
              <div style={{ marginBottom: 6 }}>
                <strong>Therapist:</strong> {pendingApproval.therapistName}
              </div>
              <div style={{ marginBottom: 6 }}>
                <strong>Slot to lock:</strong> {pendingApproval.slot}
              </div>
              <div>
                <strong>Intake summary:</strong> {pendingApproval.intakeSummary}
              </div>
            </div>

            <p style={{ fontSize: 12, color: "#6b7280", lineHeight: 1.5 }}>
              Clicking "Approve & sign" confirms you have read the informed consent agreement and authorize the
              system to lock this recurring slot.
            </p>

            <div style={{ display: "flex", gap: 12, marginTop: 20 }}>
              <button
                onClick={() => approvalResolverRef.current?.(false)}
                style={{
                  flex: 1,
                  padding: "10px 0",
                  backgroundColor: "#f3f4f6",
                  color: "#374151",
                  border: "1px solid #d1d5db",
                  borderRadius: 6,
                  cursor: "pointer",
                }}
              >
                Decline
              </button>
              <button
                onClick={() => approvalResolverRef.current?.(true)}
                style={{
                  flex: 2,
                  padding: "10px 0",
                  backgroundColor: "#6366f1",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: 6,
                  fontWeight: 600,
                  cursor: "pointer",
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
