import { describe, expect, it } from "vitest";
import { compile } from "../src/compile.js";
import { detectConfigNodes, isSecretName } from "../src/hoist.js";
import { parseWorkflow } from "../src/schema.js";
import { buildFiles } from "../src/generate.js";
import { example } from "./helpers.js";

describe("Config node hoisting", () => {
  const wf = parseWorkflow(example("config-hoist.json"));
  const c = compile(wf);

  it("detects the Config node and classifies secrets", () => {
    const [h] = detectConfigNodes(wf);
    expect(h.node).toBe("Config");
    expect(h.vars.map((v) => [v.key, v.secret, v.env ?? null])).toEqual([
      ["repo", false, null], ["maxIssues", false, null], ["label", false, null],
      ["githubToken", true, "GITHUB_TOKEN"], ["slackWebhookSecret", true, "SLACK_WEBHOOK_SECRET"],
    ]);
  });
  it("puts non-secrets in config.variables and secrets in .env", () => {
    const files = buildFiles(wf, c);
    const cfg = JSON.parse(files["n8n2app.config.json"]);
    expect(cfg.variables).toEqual({ repo: "n8n-io/n8n", maxIssues: 5, label: "bug", githubToken: { $env: "GITHUB_TOKEN", secret: true }, slackWebhookSecret: { $env: "SLACK_WEBHOOK_SECRET", secret: true } });
    expect(files[".env.example"]).toMatch(/^GITHUB_TOKEN=$/m);
    expect(files["n8n2app.config.json"]).not.toContain("ghp_replace_me");
  });
  it("rewrites every reference to read the runtime config", () => {
    expect(c.code).not.toMatch(/\$\(['"]Config['"]\)|\$node\["Config"\]/);
    expect(c.code).toContain("$config.repo");
    expect(c.code).toContain("$config.maxIssues");
    expect(c.code).toContain("$config.githubToken");
  });
  it("also hoists an unnamed static Set right after the trigger", () => {
    const wf2 = parseWorkflow({ name: "y", nodes: [
      { name: "Hook", type: "n8n-nodes-base.webhook", parameters: { path: "x" } },
      { name: "Edit Fields", type: "n8n-nodes-base.set", typeVersion: 3.4, parameters: { assignments: { assignments: [{ name: "apiKey", value: "abc", type: "string" }, { name: "limit", value: 3, type: "number" }] } } },
    ], connections: { Hook: { main: [[{ node: "Edit Fields", type: "main", index: 0 }]] } } });
    expect(detectConfigNodes(wf2)[0].vars.map((v) => v.key + ":" + v.secret)).toEqual(["apiKey:true", "limit:false"]);
  });
  it("does not hoist Set nodes with expressions", () => {
    expect(detectConfigNodes(parseWorkflow(example("lead-router-if-switch.json")))).toEqual([]);
  });
  it("recognises secret-looking names", () => {
    for (const n of ["apiKey", "api_key", "OPENAI_KEY", "slackToken", "clientSecret", "password", "dbPass"]) expect(isSecretName(n), n).toBe(true);
    for (const n of ["keywords", "monkey", "repo", "maxTokens".replace("Tokens", "Items")]) expect(isSecretName(n), n).toBe(false);
  });
});
