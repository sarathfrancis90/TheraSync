// Canonical safety policy for TheraSync.
//
// This module is the single source of truth for both crisis screening and PHI
// redaction. `frontend/src/safety.ts` is a deliberate mirror of it so the page
// can screen instantly, offline, before any network call; `test/safety-parity`
// fails the build if the two ever drift apart.

/**
 * Language associated with acute risk. Matching is substring-based on the
 * lowercased narrative: deliberately over-inclusive, because a false positive
 * costs one dismissible interstitial and a false negative costs far more.
 */
export const CRISIS_KEYWORDS = [
  "suicide",
  "suicidal",
  "kill myself",
  "want to die",
  "end my life",
  "end it all",
  "self-harm",
  "selfharm",
  "hurt myself",
  "harm myself",
  "no reason to live",
  "not worth living",
  "no point to living",
  "can't go on",
  "cant go on",
  "better off dead",
  "take my own life",
];

export const CRISIS_HOTLINES = [
  "988 Suicide & Crisis Lifeline (call or text 988)",
  "Emergency services: 911",
  "Crisis Text Line: text HOME to 741741",
];

export function detectCrisis(text) {
  const normalized = (text || "").toLowerCase();
  return CRISIS_KEYWORDS.some((keyword) => normalized.includes(keyword));
}

/**
 * High-precision PHI patterns. Each entry replaces only its capture group when
 * one is present, so surrounding context ("my name is ___") survives redaction
 * and the summary stays clinically readable.
 *
 * Ordering matters: longer, more specific patterns run first so a phone number
 * inside an address is not partially consumed by a looser rule.
 */
export const PHI_PATTERNS = [
  { label: "EMAIL", group: false, re: /\b[\w.+-]+@[\w-]+\.[\w.]{2,}\b/g },
  { label: "SSN", group: false, re: /\b\d{3}-\d{2}-\d{4}\b/g },
  { label: "PHONE", group: false, re: /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g },
  { label: "URL", group: false, re: /\bhttps?:\/\/\S+/g },
  {
    label: "ADDRESS",
    group: false,
    re: /\b\d{1,5}\s+[A-Z][A-Za-z]*(?:\s+[A-Z][A-Za-z]*)*\s+(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Court|Ct|Way)\b/g,
  },
  { label: "DATE", group: false, re: /\b(?:\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}-\d{2}-\d{2})\b/g },
  { label: "RECORD_NUMBER", group: true, re: /\b(?:MRN|record|policy|member|patient)\s*#?\s*:?\s*([A-Z0-9-]{5,})\b/gi },
  {
    label: "NAME",
    group: true,
    re: /(?:[Mm]y name is|[Ii] am|[Ii]'m|[Tt]his is|[Cc]all me|[Cc]lient|[Pp]atient)\s+([A-Z][a-z]{1,20}(?:\s+[A-Z][a-z]{1,20})?)/g,
  },
  { label: "AGE", group: true, re: /(?:[Ii] am|[Ii]'m)\s+(\d{1,3})\s*(?:years old|yo\b|y\/o)/g },
];

/**
 * Strip identifiers from free text.
 *
 * Returns the redacted string plus a per-category tally. The tally is safe to
 * hand back to an agent — it says how much was removed without saying what.
 */
export function redactPHI(text) {
  if (!text) return { redacted: "", redactions: [], redactionCount: 0 };

  let redacted = String(text);
  const tally = new Map();

  for (const { label, group, re } of PHI_PATTERNS) {
    // A fresh RegExp per pass: the shared literals carry /g, and reusing them
    // would carry lastIndex across calls.
    redacted = redacted.replace(new RegExp(re.source, re.flags), (...args) => {
      const match = args[0];
      // With a capture group the replacement targets only that group, so the
      // surrounding phrasing ("my name is ___") survives. Without one, the
      // whole match goes. Note that args[1] is the offset, not a group, when
      // the pattern captures nothing.
      const target = group ? args[1] : match;
      if (!target) return match;
      tally.set(label, (tally.get(label) || 0) + 1);
      const placeholder = `[${label}_REDACTED]`;
      return group ? match.replace(target, placeholder) : placeholder;
    });
  }

  const redactions = [...tally.entries()].map(([type, count]) => ({ type, count }));
  return {
    redacted,
    redactions,
    redactionCount: redactions.reduce((sum, r) => sum + r.count, 0),
  };
}
