import fs from "node:fs";
import path from "node:path";
import { generate } from "../src/generate.js";

export const ROOT = path.resolve(import.meta.dirname, "..");
export const EXAMPLES = fs.readdirSync(path.join(ROOT, "examples")).filter((f) => f.endsWith(".json")).sort();
export const example = (f: string) => fs.readFileSync(path.join(ROOT, "examples", f), "utf8");

/** Generate an example inside the repo (so the runtime resolves the repo's node_modules) and import it. */
export async function load(file: string) {
  const out = path.join(ROOT, ".tmp", "unit", file.replace(/\.json$/, "") + "-" + Math.random().toString(36).slice(2, 8));
  fs.rmSync(out, { recursive: true, force: true });
  const res = await generate(example(file), { out, ui: false });
  const wf = (await import(path.join(out, "src/workflow.ts"))).default;
  const rt = await import(path.join(out, "src/runtime/index.ts"));
  return { res, wf, rt, out };
}

export type Call = { url: string; method: string; headers: Record<string, string>; body: any };

/** fetch mock: routes is a list of [matcher, responder]. Records every call. */
export function mockFetch(routes: [RegExp, (c: Call) => unknown][]) {
  const calls: Call[] = [];
  const fn = async (input: any, init: any = {}) => {
    const url = String(input);
    let body: any = init.body;
    if (typeof body === "string") try { body = JSON.parse(body); } catch { /* text */ }
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    const call: Call = { url, method: init.method ?? "GET", headers, body };
    calls.push(call);
    const route = routes.find(([re]) => re.test(url));
    if (!route) return new Response(JSON.stringify({ error: "no mock for " + url }), { status: 599 });
    const r = route[1](call);
    if (r instanceof Response) return r;
    return new Response(typeof r === "string" ? r : JSON.stringify(r), { status: 200, headers: { "content-type": typeof r === "string" ? "application/xml" : "application/json" } });
  };
  return { fn, calls };
}
