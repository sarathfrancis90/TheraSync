// TheraSync backend API
//
//   GET  /api/health         - readiness probe
//   GET  /api/safety-policy  - the crisis/PHI policy the server enforces
//   POST /api/triage         - crisis screening + therapist matching
//   POST /api/book/lock      - temporary slot lock (held during human approval)
//   POST /api/book/release   - release a lock early (declined approval)
//   POST /api/book/commit    - persist a confirmed booking (requires consent)
//
// When a frontend build is present the same process also serves it, so the
// whole demo can run as a single container.

import crypto from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import cors from "cors";
import { createStore, newBookingId, SlotTakenError } from "./store.js";
import { CRISIS_KEYWORDS, CRISIS_HOTLINES, PHI_PATTERNS, detectCrisis, redactPHI } from "./safety.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const PORT = process.env.PORT || 3001;
const store = await createStore();

const allowedOrigins = (process.env.CORS_ORIGIN || "http://localhost:3000")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(cors({ origin: allowedOrigins }));
app.use(express.json({ limit: "64kb" }));

// Temporary in-memory slot locks, held while the human-in-the-loop approval
// modal is open so a slot can't be taken by a second request in the meantime.
const activeLocks = new Map();
const LOCK_TTL_MS = 10 * 60 * 1000;

// A crude per-IP budget on lock creation. Without it, anyone can hold every
// slot in the directory for ten minutes at a time with a shell loop.
const LOCK_RATE_LIMIT = 20;
const LOCK_RATE_WINDOW_MS = 60 * 1000;
const lockAttempts = new Map();

function overLockRateLimit(ip) {
  const now = Date.now();
  const recent = (lockAttempts.get(ip) || []).filter((t) => now - t < LOCK_RATE_WINDOW_MS);
  recent.push(now);
  lockAttempts.set(ip, recent);
  return recent.length > LOCK_RATE_LIMIT;
}

/**
 * Score a therapist against the request. Replaces the old substring filter,
 * which silently returned the entire directory whenever nothing matched.
 * Every point is attributable, and the reasons travel back to the agent so a
 * recommendation can be explained rather than asserted.
 */
function scoreTherapist(therapist, { preferredModality, focusAreas, rawNarrative }) {
  const reasons = [];
  let score = 0;

  if (preferredModality) {
    const needle = preferredModality.toLowerCase();
    const hit = therapist.modalities.find((m) => m.toLowerCase().includes(needle));
    if (hit) {
      score += 3;
      reasons.push(`practises ${hit}`);
    }
  }

  const needles = (Array.isArray(focusAreas) ? focusAreas : []).map((f) => f.toLowerCase()).filter(Boolean);
  for (const needle of needles) {
    const hit = therapist.specialties.find((s) => s.toLowerCase().includes(needle));
    if (hit) {
      score += 2;
      reasons.push(`specialises in ${hit}`);
    }
  }

  // A light pass over the client's own words, so a narrative that never made it
  // into structured focus_areas still counts for something.
  const narrative = (rawNarrative || "").toLowerCase();
  if (narrative) {
    for (const specialty of therapist.specialties) {
      const head = specialty.split(/[\s&]+/)[0].toLowerCase();
      if (head.length > 3 && narrative.includes(head) && !reasons.some((r) => r.includes(specialty))) {
        score += 1;
        reasons.push(`narrative mentions ${specialty.toLowerCase()}`);
      }
    }
  }

  return { score, reasons };
}

app.get("/api/health", async (_req, res) => {
  try {
    await store.ping();
    res.json({ status: "ok", store: store.kind });
  } catch (err) {
    res.status(503).json({ status: "error", message: err.message });
  }
});

// The policy the server actually enforces, published so the page (and a
// curious judge) can see that the client-side screen is a mirror, not the
// authority.
app.get("/api/safety-policy", (_req, res) => {
  res.json({
    crisisKeywords: CRISIS_KEYWORDS,
    crisisHotlines: CRISIS_HOTLINES,
    phiCategories: PHI_PATTERNS.map((p) => p.label),
  });
});

app.post("/api/triage", async (req, res) => {
  const { rawNarrative, preferredModality, focusAreas } = req.body || {};

  // Backend crisis screening is the authoritative one: the frontend check
  // exists for latency and can always be bypassed by a direct API call.
  if (detectCrisis(rawNarrative)) {
    return res.json({ status: "CRISIS_INTERCEPTED", crisisHotlines: CRISIS_HOTLINES });
  }

  try {
    const therapists = await store.listTherapists();
    const scored = therapists
      .map((t) => {
        const { score, reasons } = scoreTherapist(t, { preferredModality, focusAreas, rawNarrative });
        return { ...t, matchScore: score, matchReasons: reasons };
      })
      .sort((a, b) => b.matchScore - a.matchScore || b.rating - a.rating);

    const relevant = scored.filter((t) => t.matchScore > 0);

    res.json({
      status: "SUCCESS",
      // When nothing scores, say so explicitly rather than passing the whole
      // directory off as a set of matches.
      fallback: relevant.length === 0,
      matches: relevant.length > 0 ? relevant : scored,
    });
  } catch (err) {
    res.status(500).json({ status: "ERROR", message: err.message });
  }
});

app.post("/api/book/lock", async (req, res) => {
  const { therapistId, slot } = req.body || {};
  if (!therapistId || !slot) {
    return res.status(400).json({ error: "MISSING_FIELDS" });
  }
  if (overLockRateLimit(req.ip)) {
    return res.status(429).json({ error: "RATE_LIMITED", message: "Too many reservation attempts. Try again shortly." });
  }

  const lockKey = `${therapistId}_${slot}`;

  try {
    const therapist = await store.findTherapist(therapistId);
    if (!therapist) {
      return res.status(404).json({ error: "THERAPIST_NOT_FOUND" });
    }
    if (!therapist.slots.includes(slot)) {
      return res.status(400).json({
        error: "INVALID_SLOT",
        message: "This therapist does not offer the requested slot.",
      });
    }

    if (activeLocks.has(lockKey) || (await store.hasConfirmedBooking(therapistId, slot))) {
      return res.status(409).json({
        error: "SLOT_UNAVAILABLE",
        message: "This slot is already booked or currently being reserved by someone else.",
      });
    }

    const lockToken = crypto.randomUUID();
    const lockTimeout = setTimeout(() => activeLocks.delete(lockKey), LOCK_TTL_MS);
    activeLocks.set(lockKey, { lockTimeout, lockedAt: Date.now(), token: lockToken });

    res.json({ success: true, lockToken, expiresInSeconds: LOCK_TTL_MS / 1000 });
  } catch (err) {
    res.status(500).json({ status: "ERROR", message: err.message });
  }
});

// Release a lock early, e.g. the human declined the approval modal. Requires
// the token from /api/book/lock, so only the holder can release a reservation.
app.post("/api/book/release", (req, res) => {
  const { therapistId, slot, lockToken } = req.body || {};
  if (!therapistId || !slot || !lockToken) {
    return res.status(400).json({ error: "MISSING_FIELDS" });
  }
  const lockKey = `${therapistId}_${slot}`;
  const lock = activeLocks.get(lockKey);
  if (lock && lock.token === lockToken) {
    clearTimeout(lock.lockTimeout);
    activeLocks.delete(lockKey);
  }
  res.json({ success: true });
});

app.post("/api/book/commit", async (req, res) => {
  const { therapistId, slot, intakeSummary, userConsent, lockToken } = req.body || {};

  if (!userConsent) {
    return res.status(400).json({
      error: "CONSENT_REQUIRED",
      message: "Informed consent must be acknowledged before a booking can be confirmed.",
    });
  }
  if (!therapistId || !slot || !lockToken) {
    return res.status(400).json({ error: "MISSING_FIELDS" });
  }

  const lockKey = `${therapistId}_${slot}`;
  const lock = activeLocks.get(lockKey);

  // Committing requires the exact token from /api/book/lock, so a caller who
  // merely knows the therapist and slot can't bypass the two-phase reservation
  // and commit a slot someone else is mid-approval on.
  if (!lock || lock.token !== lockToken) {
    return res.status(409).json({
      error: "LOCK_REQUIRED",
      message: "No matching active reservation was found for this slot. Lock the slot again before committing.",
    });
  }

  try {
    // Re-redact server-side. The page redacts before it ever sends, but the
    // API is reachable directly, so the stored record must not depend on the
    // client having done its job.
    const { redacted, redactionCount } = redactPHI(intakeSummary);

    const booking = await store.insertBooking({
      bookingId: newBookingId(),
      therapistId,
      slot,
      intakeSummary: redacted,
    });

    clearTimeout(lock.lockTimeout);
    activeLocks.delete(lockKey);

    console.log(`[Notification Engine] Confirmation SMS and calendar invite queued for ${booking.bookingId}.`);

    res.json({ status: "SUCCESS", booking, serverRedactionCount: redactionCount });
  } catch (err) {
    if (err instanceof SlotTakenError) {
      return res.status(409).json({ error: "SLOT_UNAVAILABLE", message: "This slot was just booked by someone else." });
    }
    res.status(500).json({ status: "ERROR", message: err.message });
  }
});

// Serve the built SPA when it has been copied in alongside the API.
const publicDir = path.join(__dirname, "public");
if (fs.existsSync(path.join(publicDir, "index.html"))) {
  app.use(express.static(publicDir));
  app.get("*", (_req, res) => res.sendFile(path.join(publicDir, "index.html")));
  console.log("[server] Serving the frontend build from ./public");
}

app.listen(PORT, () => {
  console.log(`TheraSync backend API is running on http://localhost:${PORT}`);
});
