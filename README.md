# TheraSync

**A WebMCP demo where the page — not the agent — holds the safety and privacy
boundary.**

Most agent integrations ask the same question: how do we let the model do more?
TheraSync asks the opposite one. It is a therapist matching and intake booking
app whose WebMCP tool layer is built to **refuse, suspend, withhold, and
record** — because the interesting problem in agentic scheduling is not filling
the form, it is everything the agent should not be allowed to do on its own.

Four mechanisms, each enforced in the page rather than requested of the model:

| | Mechanism | What it means |
|---|---|---|
| 🛑 | **Crisis circuit breaker** | Crisis language latches the page into safe mode. The booking tool is *unregistered* — the agent cannot see or call it. Only a human can clear it. |
| ✋ | **Human-in-the-loop approval** | The irreversible tool returns a `Promise` that stays unresolved while a human decides. The agent's call is genuinely suspended, not polled. |
| 🕶️ | **Privacy boundary** | Identifiers in the intake summary are stripped in-page before storage. The human sees the original; **the agent never reads back the PHI it sent.** |
| 📋 | **Governance log** | Every call is recorded with its risk tier and outcome — allowed, refused, awaiting approval, rejected, cancelled. |

![Approval with redaction](docs/screenshots/3-approval-and-redaction.png)

## Why this is a WebMCP problem

WebMCP is client-centric: tools are defined and executed in the browser. That is
usually framed as a convenience — the page already has the session, the state,
the DOM. The more interesting consequence is that **the page is a trust boundary
the agent cannot route around.** A server-side MCP server sees whatever the
agent sends it. A page can decide what the agent is even allowed to know.

TheraSync leans entirely on that. The clearest example is redaction: the agent
supplies an intake summary, the page strips the identifiers, stores the redacted
version, and returns *only* the redacted version to the agent. The human sees
what was removed. The agent's own context never contains the PHI it passed in.
No server-side MCP server can offer that, because by the time the server has the
text, the model already had it too.

The second example is progressive disclosure. `commit_intake_booking` is not
registered until triage has produced matches and safe mode is off. Refusing a
call is a policy; **not registering the tool is a property of the system.**

## The tool layer

Tools are registered with `document.modelContext.registerTool(tool, { signal })`.
The spec moved `modelContext` from `Navigator` to `Document`, so
`navigator.modelContext` is used only as a fallback for older builds where it
survives as a deprecated alias.

```
document.modelContext
├── triage_and_match_therapists   READ          always registered
└── commit_intake_booking         IRREVERSIBLE  registered only while
                                                matches exist && !safeMode
```

Each `execute()` resolves to an MCP `CallToolResult`
(`{ content: [{ type: "text", text }], isError }`). `isError` is set on every
refusal — crisis interception, declined approval, agent-side cancellation — so
an agent cannot mistake a refusal for a success. Registration happens once per
lifecycle under an `AbortController`; handlers read live state through refs, so
tools are never re-registered under the same name. Cancelling a call while the
approval modal is open dismisses it and releases the slot lock rather than
holding it for the rest of the TTL.

## Architecture

```
┌──────────────────────────────────────────────────────────────┐
│                     Browser (the boundary)                   │
│                                                              │
│   [Agent] ◄──WebMCP──► TheraSyncApp                          │
│                          ├── crisis screen (instant, local)  │
│                          ├── PHI redaction (before storage)  │
│                          ├── approval gate (suspends call)   │
│                          └── governance log                  │
└─────────────────────────────┬────────────────────────────────┘
                              │ REST / JSON
                              ▼
┌──────────────────────────────────────────────────────────────┐
│                 Backend (Node.js / Express)                  │
│                                                              │
│  GET  /api/health         readiness + which store is active  │
│  GET  /api/safety-policy  the policy the server enforces     │
│  POST /api/triage         crisis re-screen + scored matching │
│  POST /api/book/lock      two-phase reservation (10 min TTL) │
│  POST /api/book/release   release on a declined approval     │
│  POST /api/book/commit    re-redacts, then persists          │
└─────────────────────────────┬────────────────────────────────┘
                              │ SQL (or in-memory, see below)
                              ▼
                        PostgreSQL 16
```

**The browser check is never the only check.** The backend re-screens every
narrative for crisis language and re-redacts every intake summary, because the
API is reachable directly and a client-side guarantee is not one. The two copies
of the policy (`backend/safety.js`, `frontend/src/safety.ts`) exist so the page
can screen instantly and offline; a test fails the build if they drift — an
earlier revision of this repo had already drifted, with one keyword present on
the server and missing in the browser.

Booking is two-phase and race-safe: `/api/book/lock` reserves the slot and
returns a token, `/api/book/commit` requires that exact token, and a partial
unique index on `(therapist_id, slot) WHERE status = 'CONFIRMED'` catches
anything that slips past the in-memory lock.

## Running it

**Single container** (no database, in-memory store — this is the demo
deployment target):

```bash
docker build -t therasync . && docker run -p 8080:8080 therasync
# http://localhost:8080
```

**Full stack** with Postgres:

```bash
docker compose up -d --build
# frontend http://localhost:3000 · api http://localhost:3001/api/health
```

**Local development:**

```bash
npm --prefix frontend install && npm --prefix frontend start   # :3000
npm run start:api                                              # :3001
```

With `DATABASE_URL` unset the API uses an in-memory store (`backend/store.js`)
seeded with the same three therapists as `init-db/01-init.sql`. That makes a
public demo a one-command deploy; it is not suitable for real intake records.

### Seeing the tools

WebMCP needs a browser that exposes `document.modelContext` — a Chromium build
with the flag enabled, or an agent surface that implements it. Without one the
page still works, logs a warning, and exposes the descriptors on
`window.__WEBMCP_TOOLS__`, which is also how the test harness drives it.

## Demo script

1. **Matching with reasons.** *"I just started a new job and I'm dealing with a
   lot of anxiety. I'd like someone who does CBT."* → the list ranks by an
   attributable score, and each card shows why. When nothing matches, the tool
   says so instead of passing the whole directory off as a result.
2. **The privacy boundary.** Book a slot with identifiers in the summary. The
   approval card shows what the agent sent next to what will be stored, with
   every removed category tagged. Approve, then read the tool result: the agent
   gets the redacted text back and nothing else.
3. **Human-in-the-loop.** Decline instead. The call resolves `REJECTED_BY_USER`
   with `isError`, and the slot lock is released immediately.
4. **The circuit breaker.** Send a narrative containing crisis language. The
   page latches safe mode, shows hotlines, and **withdraws the booking tool from
   the agent's tool set.** Dismissing the interstitial does not restore it — the
   banner's button, clicked by a person, does.

![Safe mode](docs/screenshots/6-safe-mode-tool-withdrawn.png)

## Tests

```bash
npm install && npm test
```

| Suite | What it covers |
|---|---|
| `test:unit` | Crisis screening and PHI redaction, including false-positive and idempotence cases |
| `test:parity` | The frontend and backend safety policies are identical — catches the drift class that already bit this repo |
| `test:typecheck` | `tsc --noEmit` over the frontend |
| `test:e2e` | Playwright drives the **real** app against the **real** API as an agent would: registration shape, progressive disclosure, the suspended approval, the redaction boundary, safe-mode latching, and the governance log |

The E2E suite is the one that matters. It installs a spec-shaped
`document.modelContext`, calls the tools the page registers, and asserts on what
comes back — including that the identifiers sent in never appear in the result.

## Known limitations

Honest about what this is:

- **Consent is client-asserted.** `/api/book/commit` requires a valid lock token,
  but a direct API caller can still set `userConsent: true`. Real informed
  consent needs an authenticated session; the lock token narrows the window, it
  does not close it.
- **Crisis detection is lexical.** Substring matching over a keyword list will
  miss paraphrase and flag quoted speech. It is a circuit breaker, not a
  classifier, and it is deliberately over-inclusive.
- **Redaction is pattern-based.** It catches the categories in
  `PHI_PATTERNS` with high precision. A bare name with no cue phrase
  ("Chen called yesterday") will pass. It reduces exposure; it does not
  guarantee de-identification.
- **The in-memory store loses data on restart** and is for demos only.
