import { test } from "node:test";
import assert from "node:assert/strict";
import { detectCrisis, redactPHI } from "../safety.js";

test("crisis screening catches direct risk language", () => {
  for (const phrase of [
    "I want to die",
    "there is no reason to live",
    "I'd be better off dead",
    "I think about suicide",
    "I can't go on like this",
  ]) {
    assert.equal(detectCrisis(phrase), true, `missed: ${phrase}`);
  }
});

test("crisis screening leaves routine distress alone", () => {
  for (const phrase of [
    "work has been really stressful and I am not sleeping",
    "my relationship is struggling",
    "I want to find a CBT therapist",
    "",
  ]) {
    assert.equal(detectCrisis(phrase), false, `false positive: ${phrase}`);
  }
});

test("redaction removes every supported identifier category", () => {
  const input =
    "My name is Sarah Chen, I'm 34 years old. Reach me on (555) 123-4567 or sarah@example.com. " +
    "I live at 42 Maple Street. DOB 03/14/1991. SSN 123-45-6789. MRN: AB12345. See https://example.com/x.";
  const { redacted, redactionCount } = redactPHI(input);

  for (const leak of ["Sarah Chen", "555", "sarah@example.com", "42 Maple Street", "03/14/1991", "123-45-6789", "AB12345", "https://"]) {
    assert.ok(!redacted.includes(leak), `leaked ${leak}: ${redacted}`);
  }
  assert.ok(redactionCount >= 8, `expected >= 8 redactions, got ${redactionCount}`);
});

test("redaction preserves clinical prose", () => {
  const clinical = "Client reports workplace burnout, disrupted sleep, and wants CBT on Thursday evenings.";
  const { redacted, redactionCount } = redactPHI(clinical);
  assert.equal(redacted, clinical);
  assert.equal(redactionCount, 0);
});

test("redaction is idempotent", () => {
  const once = redactPHI("Call me at (555) 123-4567").redacted;
  assert.equal(redactPHI(once).redacted, once);
});

test("redaction tally reports categories without revealing values", () => {
  const { redactions } = redactPHI("email me at a@b.com");
  assert.deepEqual(redactions, [{ type: "EMAIL", count: 1 }]);
});
