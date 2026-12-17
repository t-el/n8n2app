import { describe, expect, it } from "vitest";
import { compile } from "../src/compile.js";
import { parseWorkflow, WorkflowParseError } from "../src/schema.js";
import { buildFiles } from "../src/generate.js";
import { EXAMPLES, example } from "./helpers.js";

describe("parse", () => {
  it("rejects non-workflows with a readable error", () => {
    expect(() => parseWorkflow("{nope")).toThrow(WorkflowParseError);
    expect(() => parseWorkflow({ hello: 1 })).toThrow(/doesn't look like an n8n workflow/);
  });
  it("unwraps n8n.io template API responses", () => {
    const wf = JSON.parse(example("lead-router-if-switch.json"));
    expect(parseWorkflow({ workflow: { id: 1, name: "From template", workflow: wf } }).nodes.length).toBe(wf.nodes.length);
  });
});

describe.each(EXAMPLES)("%s", (file) => {
  const wf = parseWorkflow(example(file));
  const c = compile(wf);
  it("compiles to a stable workflow.ts", () => {
    expect(c.code).toMatchSnapshot();
  });
  it("reports coverage, triggers and env", () => {
    expect({ coverage: c.coverage, triggers: c.triggers.map((t) => t.kind + ":" + (t.path ?? t.crons?.join(",") ?? "")), env: c.env.map((e) => e.name), nodes: c.nodes.map((n) => n.status + " " + n.name) }).toMatchSnapshot();
  });
  it("emits all deploy files", () => {
    const files = buildFiles(wf, c);
    for (const f of ["package.json", "Dockerfile", "fly.toml", "railway.json", "vercel.json", ".env.example", "n8n2app.config.json", "README.md", "src/workflow.ts"]) expect(files[f], f).toBeTruthy();
    expect(JSON.parse(files["package.json"]).dependencies.hono).toBeTruthy();
    expect(files[".env.example"]).toMatchSnapshot();
  });
});

describe("unsupported nodes", () => {
  it("become TODO stubs instead of crashing", () => {
    const c = compile(parseWorkflow({ name: "x", nodes: [
      { name: "Start", type: "n8n-nodes-base.manualTrigger", parameters: {} },
      { name: "Mystery", type: "n8n-nodes-community.whatever", parameters: { a: "={{ $json.x }}" } },
    ], connections: { Start: { main: [[{ node: "Mystery", type: "main", index: 0 }]] } } }));
    expect(c.coverage).toBe(50);
    expect(c.code).toContain("ctx.todo(");
    expect(c.nodes.find((n) => n.name === "Mystery")?.status).toBe("todo");
  });
});
