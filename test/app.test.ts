import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { load, mockFetch } from "./helpers.js";

const { out } = await load("config-hoist.json");
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "n8n2app-app-"));
process.env.N8N2APP_CONFIG = path.join(out, "n8n2app.config.json");
process.env.DATA_DIR = DATA;
process.env.GITHUB_TOKEN = "ghp_live_secret";
const { createApp } = await import(path.join(out, "src/app.ts"));
const { app } = createApp();
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.UI_PASSWORD;
});

describe("generated server: Settings tab API", () => {
  it("lists variables with secrets masked and read-only", async () => {
    const vars = await (await app.request("/api/settings")).json();
    expect(vars.map((v: any) => v.key)).toEqual(["repo", "maxIssues", "label", "githubToken", "slackWebhookSecret"]);
    const tok = vars.find((v: any) => v.key === "githubToken");
    expect(tok).toMatchObject({ secret: true, env: "GITHUB_TOKEN", set: true, value: "••••••••" });
    expect(JSON.stringify(vars)).not.toContain("ghp_live_secret");
    expect(vars.find((v: any) => v.key === "slackWebhookSecret")).toMatchObject({ set: false, value: "" });
  });
  it("persists edits to a JSON file, ignores secrets, and the next run uses them", async () => {
    const res = await app.request("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: "vercel/next.js", maxIssues: "3", githubToken: "hacked" }) });
    const vars = await res.json();
    expect(vars.find((v: any) => v.key === "maxIssues")).toMatchObject({ value: 3, edited: true });
    expect(JSON.parse(fs.readFileSync(path.join(DATA, "settings.json"), "utf8"))).toEqual({ repo: "vercel/next.js", maxIssues: 3 });

    const m = mockFetch([[/api\.github\.com/, () => [{ title: "t", html_url: "u", user: { login: "a" } }]]]);
    vi.stubGlobal("fetch", m.fn);
    const run = await (await app.request("/api/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wait: true }) })).json();
    expect(run.status, run.record?.error).toBe("success");
    expect(m.calls[0].url).toBe("https://api.github.com/repos/vercel/next.js/issues?per_page=3&labels=bug");
    expect(m.calls[0].headers.authorization).toBe("Bearer ghp_live_secret");
    const runs = await (await app.request("/api/runs")).json();
    expect(runs[0]).toMatchObject({ id: run.id, status: "success" });
  });
  it("protects the UI, API and Settings with the UI password (webhooks and health stay open)", async () => {
    process.env.UI_PASSWORD = "s3cret";
    expect((await app.request("/api/settings")).status).toBe(401);
    expect((await app.request("/api/settings", { headers: { authorization: "Basic " + btoa("admin:s3cret") } })).status).toBe(200);
    expect((await app.request("/healthz")).status).toBe(200);
  });
  it("serves metadata for the UI", async () => {
    const meta = await (await app.request("/api/meta")).json();
    expect(meta).toMatchObject({ title: "GitHub Issue Digest", theme: "system", variables: 5 });
    expect(meta.triggers[0]).toMatchObject({ kind: "manual" });
    expect(meta.steps.map((s: any) => s.name)).toContain("Loop Over Items");
  });
});
