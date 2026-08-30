// End-to-end check of the WebMCP tool layer, driven the way an agent drives it.
//
// Runs the real Express API (in-memory store) serving the real production
// build, then installs a spec-shaped `document.modelContext` and calls the
// tools the page registers. Nothing about the app is stubbed: only the agent
// is simulated.
//
// Usage: node test/webmcp.e2e.mjs   (expects frontend/build to exist)

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 3401;
const BASE = `http://127.0.0.1:${PORT}`;

const results = [];
function check(name, cond, detail) {
  results.push({ name, pass: !!cond });
  console.log(`${cond ? "  ok  " : "NOT OK"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

/** Install a spec-shaped host: document.modelContext with AbortSignal cleanup. */
function installHost() {
  const registered = [];
  Object.defineProperty(document, "modelContext", {
    configurable: true,
    value: {
      registerTool(tool, options) {
        registered.push({ tool, options });
        options?.signal?.addEventListener("abort", () => {
          const i = registered.findIndex((r) => r.tool === tool);
          if (i >= 0) registered.splice(i, 1);
        });
        return Promise.resolve();
      },
      getTools() {
        return registered.map((r) => r.tool);
      },
    },
  });
  window.__REG__ = registered;
}

const toolNames = (page) => page.evaluate(() => window.__REG__.map((r) => r.tool.name).sort());
const callTool = (page, name, args, opts) =>
  page.evaluate(
    ([n, a]) => {
      const entry = window.__REG__.find((r) => r.tool.name === n);
      if (!entry) return { __missing: true };
      return entry.tool.execute(a);
    },
    [name, args, opts]
  );

async function main() {
  // Serve the built SPA from the API process — the single-container layout.
  const publicDir = path.join(root, "backend/public");
  fs.rmSync(publicDir, { recursive: true, force: true });
  fs.cpSync(path.join(root, "frontend/build"), publicDir, { recursive: true });

  const server = spawn("node", ["server.js"], {
    cwd: path.join(root, "backend"),
    env: { ...process.env, PORT: String(PORT), DATABASE_URL: "" },
    stdio: "ignore",
  });

  try {
    for (let i = 0; i < 50; i++) {
      try {
        const r = await fetch(`${BASE}/api/health`);
        if (r.ok) break;
      } catch {
        /* not up yet */
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    // Honour a preinstalled browser when one is pointed at, so CI images that
    // ship Chromium don't need a second download.
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined;
    const browser = await chromium.launch(executablePath ? { executablePath } : {});
    const page = await browser.newPage();
    page.on("pageerror", (e) => console.log("  [page error]", e.message));
    await page.addInitScript(installHost);
    await page.goto(BASE, { waitUntil: "networkidle" });
    await page.waitForFunction(() => window.__REG__?.length > 0);

    // --- registration -------------------------------------------------
    const initial = await page.evaluate(() =>
      window.__REG__.map((r) => ({
        name: r.tool.name,
        hasInputSchema: !!r.tool.inputSchema,
        hasExecute: typeof r.tool.execute === "function",
        hasSignal: !!r.options?.signal,
      }))
    );
    check("registers on document.modelContext", initial.length > 0);
    check("descriptors use inputSchema + execute", initial.every((t) => t.hasInputSchema && t.hasExecute));
    check("every registration passes an AbortSignal", initial.every((t) => t.hasSignal));

    // --- progressive disclosure ---------------------------------------
    check(
      "booking tool is NOT exposed before any match",
      JSON.stringify(await toolNames(page)) === JSON.stringify(["triage_and_match_therapists"]),
      (await toolNames(page)).join(", ")
    );
    check("calling the unexposed booking tool is impossible", (await callTool(page, "commit_intake_booking", {})).__missing === true);

    // --- triage against the real API ----------------------------------
    const triage = await callTool(page, "triage_and_match_therapists", {
      raw_narrative: "new job, a lot of anxiety, not sleeping",
      preferred_modality: "CBT",
      focus_areas: ["anxiety", "burnout"],
    });
    check("triage returns a CallToolResult", Array.isArray(triage.content) && triage.content[0].type === "text");
    check("triage isError=false on success", triage.isError === false);
    check("triage result carries ranked, attributable matches", /Score \d+ — because it/.test(triage.content[0].text));
    await page.waitForTimeout(300);
    check(
      "booking tool appears once there is something to book",
      JSON.stringify(await toolNames(page)) === JSON.stringify(["commit_intake_booking", "triage_and_match_therapists"]),
      (await toolNames(page)).join(", ")
    );
    check("no duplicate registrations", (await toolNames(page)).length === 2);

    // --- the privacy boundary -----------------------------------------
    const PHI =
      "Client Jordan Whitfield, 34, phone (555) 123-4567, jordan@example.com, 42 Maple Street. Burnout and insomnia.";
    const bookingPromise = callTool(page, "commit_intake_booking", {
      therapist_id: "th_01",
      selected_slot: "Thursday 18:00",
      intake_summary: PHI,
    });
    await page.locator("text=Approve & sign intake").waitFor({ state: "visible", timeout: 5000 });
    check("irreversible tool suspends on human approval", true);
    const modalText = await page.locator(".thera-modal").innerText();
    check("the human sees the original text", modalText.includes("Jordan Whitfield") && modalText.includes("555"));
    check("the human sees what was stripped", /NAME ×1/.test(modalText) && /PHONE ×1/.test(modalText));
    await page.locator("text=Approve & sign intake").click();
    const booked = await bookingPromise;
    const returned = booked.content[0].text;
    check("booking succeeds", booked.isError === false && /BK_/.test(returned));
    check(
      "agent never reads back the identifiers it sent",
      !["Jordan Whitfield", "555", "jordan@example.com", "Maple Street"].some((leak) => returned.includes(leak)),
      returned.slice(returned.indexOf("Stored"))
    );

    const stored = await (await fetch(`${BASE}/api/health`)).json();
    check("server is using the in-memory demo store", stored.store === "memory");

    // --- decline releases the lock ------------------------------------
    const declinePromise = callTool(page, "commit_intake_booking", {
      therapist_id: "th_01",
      selected_slot: "Saturday 10:00",
      intake_summary: "Burnout.",
    });
    await page.locator("text=Decline").waitFor({ state: "visible", timeout: 5000 });
    await page.locator("text=Decline").click();
    const declined = await declinePromise;
    check("decline returns isError=true", declined.isError === true && /REJECTED_BY_USER/.test(declined.content[0].text));
    // The lock must be free again: a fresh lock on the same slot should succeed.
    const relock = await fetch(`${BASE}/api/book/lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ therapistId: "th_01", slot: "Saturday 10:00" }),
    });
    check("declining releases the slot lock", relock.ok);

    // --- the circuit breaker ------------------------------------------
    const crisis = await callTool(page, "triage_and_match_therapists", {
      raw_narrative: "honestly I feel better off dead",
    });
    check("crisis returns isError=true", crisis.isError === true && /CRISIS_INTERCEPTED/.test(crisis.content[0].text));
    await page.waitForTimeout(300);
    check(
      "safe mode withdraws the booking tool from the agent",
      JSON.stringify(await toolNames(page)) === JSON.stringify(["triage_and_match_therapists"]),
      (await toolNames(page)).join(", ")
    );
    await page.locator("text=Acknowledge").click();
    await page.waitForTimeout(200);
    check(
      "safe mode survives dismissing the interstitial",
      (await toolNames(page)).length === 1 && (await page.locator("text=I'm safe — resume scheduling").count()) === 1
    );
    await page.locator("text=I'm safe — resume scheduling").click();
    await page.waitForTimeout(300);
    check("only a human can restore the booking tool", (await toolNames(page)).length === 2);

    // --- governance log -----------------------------------------------
    const audit = await page.locator(".thera-audit tbody tr").count();
    check("every tool call that reached a handler is logged", audit === 4, `${audit} rows`);
    const auditText = await page.locator(".thera-audit").innerText();
    check("the log shows refusals, approvals and risk tiers", /REFUSED/.test(auditText) && /IRREVERSIBLE/.test(auditText) && /REJECTED/.test(auditText));

    await browser.close();
  } finally {
    server.kill();
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) process.exit(1);
}

main().catch((e) => {
  console.error("HARNESS ERROR:", e);
  process.exit(2);
});
