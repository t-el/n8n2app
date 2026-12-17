/**
 * End-to-end: generate an example, npm install it, boot the server and hit the webhook.
 * Needs network access for npm install (runs in CI).
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROOT } from "./helpers.js";

const TSX = path.join(ROOT, "node_modules/tsx/dist/cli.mjs");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "n8n2app-e2e-"));
const out = path.join(dir, "lead-router");
const port = 3900 + Math.floor(Math.random() * 500);
const base = "http://127.0.0.1:" + port;
let server: ChildProcess;
let logs = "";

beforeAll(async () => {
  execFileSync(process.execPath, [TSX, "src/cli.ts", "examples/lead-router-if-switch.json", "-o", out, "--title", "Lead Router E2E", "--color", "#6366f1", "--theme", "dark"], { cwd: ROOT, stdio: "pipe" });
  execFileSync("npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: out, stdio: "pipe", timeout: 240_000 });
  server = spawn(process.execPath, [path.join(out, "node_modules/tsx/dist/cli.mjs"), "src/server.ts"], { cwd: out, env: { ...process.env, PORT: String(port), N8N2APP_LOG: "quiet" } });
  server.stdout?.on("data", (d) => (logs += d));
  server.stderr?.on("data", (d) => (logs += d));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(base + "/healthz")).ok) return;
    } catch { /* booting */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("server did not start:\n" + logs);
}, 300_000);

afterAll(() => {
  server?.kill();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("generated app (e2e)", () => {
  it("answers the webhook with the last node's output", async () => {
    const res = await fetch(base + "/webhook/lead", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Ada", email: "ADA@x.io", score: 92, country: "us" }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ name: "Ada", email: "ada@x.io", score: 92, country: "US", team: "us-sales", sla_hours: 4, tag: "us-sales:US" });
  });
  it("returns 404 for unknown webhooks", async () => {
    expect((await fetch(base + "/webhook/nope", { method: "POST" })).status).toBe(404);
  });
  it("serves the UI and its metadata", async () => {
    const html = await (await fetch(base + "/")).text();
    expect(html).toContain('<div id="root">');
    const meta = await (await fetch(base + "/api/meta")).json();
    expect(meta).toMatchObject({ title: "Lead Router E2E", color: "#6366f1", theme: "dark" });
    expect(meta.triggers[0].fields.map((f: any) => f.name)).toEqual(["name", "email", "score", "country"]);
  });
  it("runs from the UI API and keeps history", async () => {
    const run = await (await fetch(base + "/api/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ data: { name: "Bo", email: "b@x.fr", score: 20, country: "fr" }, wait: true }) })).json();
    expect(run.status).toBe("success");
    expect(run.record.result[0].team).toBe("nurture");
    expect(run.record.steps.map((s: any) => s.node)).toContain("Nurture");
    const runs = await (await fetch(base + "/api/runs")).json();
    expect(runs.length).toBeGreaterThanOrEqual(2);
  });
});
