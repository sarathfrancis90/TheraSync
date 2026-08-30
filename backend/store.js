// Storage for therapists and bookings.
//
// Two interchangeable implementations behind one interface:
//
//   - Postgres, used whenever DATABASE_URL is set. Authoritative, and the
//     partial unique index on (therapist_id, slot) is what actually prevents
//     double-booking under concurrency.
//   - In-memory, used when DATABASE_URL is absent. Lets the whole app run as a
//     single container with no database attached, which is what makes a public
//     demo deployment a one-command affair. Data is lost on restart, so this is
//     for demos only — never for real intake records.

import crypto from "crypto";

export const SEED_THERAPISTS = [
  {
    id: "th_01",
    name: "Dr. Sarah Chen, Ph.D.",
    title: "Clinical Psychologist / Senior CBT Supervisor",
    modalities: ["CBT", "ACT (Acceptance and Commitment Therapy)"],
    specialties: ["Workplace Burnout", "Generalized Anxiety", "Perfectionism"],
    rating: 4.98,
    slots: ["Thursday 18:00", "Saturday 10:00"],
  },
  {
    id: "th_02",
    name: "Marcus Vance, LMFT",
    title: "Licensed Marriage & Family Therapist",
    modalities: ["Psychodynamic", "Emotionally Focused Therapy (EFT)"],
    specialties: ["Intimate Relationships", "Family-of-Origin Trauma", "Identity"],
    rating: 4.92,
    slots: ["Wednesday 19:30", "Friday 16:00"],
  },
  {
    id: "th_03",
    name: "Dr. Amara Okafor, Psy.D.",
    title: "Clinical Psychologist / Trauma Specialist",
    modalities: ["EMDR", "CBT", "Somatic Experiencing"],
    specialties: ["PTSD", "Grief & Loss", "Medical Trauma"],
    rating: 4.95,
    slots: ["Tuesday 17:00", "Thursday 12:00"],
  },
];

/** Raised when a booking would violate the one-confirmed-booking-per-slot rule. */
export class SlotTakenError extends Error {
  constructor() {
    super("SLOT_TAKEN");
    this.name = "SlotTakenError";
  }
}

export function newBookingId() {
  // A UUID rather than a timestamp: two commits in the same millisecond would
  // otherwise collide on the bookings primary key.
  return `BK_${crypto.randomUUID()}`;
}

function createMemoryStore() {
  const therapists = SEED_THERAPISTS.map((t) => ({ ...t }));
  const bookings = [];

  return {
    kind: "memory",
    async ping() {
      return true;
    },
    async listTherapists() {
      return therapists.map((t) => ({ ...t })).sort((a, b) => b.rating - a.rating);
    },
    async findTherapist(id) {
      const found = therapists.find((t) => t.id === id);
      return found ? { ...found } : null;
    },
    async hasConfirmedBooking(therapistId, slot) {
      return bookings.some(
        (b) => b.therapistId === therapistId && b.slot === slot && b.status === "CONFIRMED"
      );
    },
    async insertBooking({ bookingId, therapistId, slot, intakeSummary }) {
      if (await this.hasConfirmedBooking(therapistId, slot)) throw new SlotTakenError();
      bookings.push({ bookingId, therapistId, slot, intakeSummary, status: "CONFIRMED" });
      return { bookingId, therapistId, slot, intakeSummary, status: "CONFIRMED" };
    },
  };
}

function createPostgresStore(pool) {
  return {
    kind: "postgres",
    async ping() {
      await pool.query("SELECT 1");
      return true;
    },
    async listTherapists() {
      const { rows } = await pool.query("SELECT * FROM therapists ORDER BY rating DESC");
      // NUMERIC comes back from pg as a string; the API contract says number.
      return rows.map((r) => ({ ...r, rating: Number(r.rating) }));
    },
    async findTherapist(id) {
      const { rows } = await pool.query("SELECT * FROM therapists WHERE id = $1", [id]);
      if (rows.length === 0) return null;
      return { ...rows[0], rating: Number(rows[0].rating) };
    },
    async hasConfirmedBooking(therapistId, slot) {
      const { rowCount } = await pool.query(
        `SELECT 1 FROM bookings WHERE therapist_id = $1 AND slot = $2 AND status = 'CONFIRMED'`,
        [therapistId, slot]
      );
      return rowCount > 0;
    },
    async insertBooking({ bookingId, therapistId, slot, intakeSummary }) {
      try {
        await pool.query(
          `INSERT INTO bookings (booking_id, therapist_id, slot, intake_summary, consent_acknowledged, status)
           VALUES ($1, $2, $3, $4, $5, 'CONFIRMED')`,
          [bookingId, therapistId, slot, intakeSummary || null, true]
        );
      } catch (err) {
        // 23505 = unique violation, i.e. the partial index caught a race that
        // slipped past the in-memory lock.
        if (err.code === "23505") throw new SlotTakenError();
        throw err;
      }
      return { bookingId, therapistId, slot, intakeSummary, status: "CONFIRMED" };
    },
  };
}

export async function createStore() {
  if (!process.env.DATABASE_URL) {
    console.log("[store] DATABASE_URL not set — using the in-memory demo store.");
    return createMemoryStore();
  }
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  console.log("[store] Using Postgres.");
  return createPostgresStore(pool);
}
