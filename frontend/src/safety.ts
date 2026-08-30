// Mirror of `backend/safety.js`.
//
// The page needs to screen and redact instantly, before any network call, so
// the policy is duplicated here rather than fetched. The backend copy remains
// authoritative — it re-screens and re-redacts every request, because this one
// can be bypassed by anyone calling the API directly.
//
// `npm run test:parity` (at the repo root) fails if the two copies drift.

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

export function detectCrisis(text: string): boolean {
  const normalized = (text || "").toLowerCase();
  return CRISIS_KEYWORDS.some((keyword) => normalized.includes(keyword));
}

export interface PhiPattern {
  label: string;
  group: boolean;
  re: RegExp;
}

export const PHI_PATTERNS: PhiPattern[] = [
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

export interface Redaction {
  type: string;
  count: number;
}

export interface RedactionResult {
  redacted: string;
  redactions: Redaction[];
  redactionCount: number;
}

export function redactPHI(text: string): RedactionResult {
  if (!text) return { redacted: "", redactions: [], redactionCount: 0 };

  let redacted = String(text);
  const tally = new Map<string, number>();

  for (const { label, group, re } of PHI_PATTERNS) {
    redacted = redacted.replace(new RegExp(re.source, re.flags), (...args: any[]) => {
      const match = args[0] as string;
      // args[1] is the offset, not a capture, when the pattern captures nothing.
      const target = group ? (args[1] as string) : match;
      if (!target) return match;
      tally.set(label, (tally.get(label) || 0) + 1);
      const placeholder = `[${label}_REDACTED]`;
      return group ? match.replace(target, placeholder) : placeholder;
    });
  }

  const redactions = [...tally.entries()].map(([type, count]) => ({ type, count }));
  return { redacted, redactions, redactionCount: redactions.reduce((sum, r) => sum + r.count, 0) };
}
