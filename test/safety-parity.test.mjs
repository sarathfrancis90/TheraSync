// The crisis and PHI policy exists twice: once in backend/safety.js (the
// authority) and once in frontend/src/safety.ts (so the page can screen
// instantly, offline). Two copies of a safety rule are a liability the moment
// they disagree — an earlier revision of this repo had already drifted, with
// one keyword present on the server and missing in the browser.
//
// This test compares the two files structurally and fails on any divergence.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const backend = fs.readFileSync(path.join(root, "backend/safety.js"), "utf8");
const frontend = fs.readFileSync(path.join(root, "frontend/src/safety.ts"), "utf8");

function stringArray(source, name) {
  const match = source.match(new RegExp(`${name}[^=]*=\\s*\\[([\\s\\S]*?)\\];`));
  assert.ok(match, `${name} not found`);
  return [...match[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
}

// Regex literals here contain unescaped "/" inside character classes, so
// parsing them field-by-field is unreliable. Compare the whole array body with
// whitespace stripped instead: any change to a pattern, its capture flag, or
// the order they run in shows up as a difference.
function phiPatternBlock(source) {
  const match = source.match(/PHI_PATTERNS[^=]*=\s*\[([\s\S]*?)\n\];/);
  assert.ok(match, "PHI_PATTERNS not found");
  const body = match[1].replace(/\s+/g, "");
  assert.ok(body.split("label:").length - 1 >= 8, "expected the full pattern set");
  return body;
}

test("crisis keyword lists are identical", () => {
  assert.deepEqual(stringArray(frontend, "CRISIS_KEYWORDS"), stringArray(backend, "CRISIS_KEYWORDS"));
});

test("crisis hotline lists are identical", () => {
  assert.deepEqual(stringArray(frontend, "CRISIS_HOTLINES"), stringArray(backend, "CRISIS_HOTLINES"));
});

test("PHI patterns are identical in label, order, capture and expression", () => {
  assert.equal(phiPatternBlock(frontend), phiPatternBlock(backend));
});
