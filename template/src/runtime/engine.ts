import { DateTime } from "luxon";
import { clone, sleep } from "./helpers.js";

export type Json = any;
export interface Item {
  json: Json;
  binary?: Record<string, unknown>;
  pairedItem?: unknown;
}
export interface FieldDef {
  name: string;
  in?: "body" | "query";
  label?: string;
  type?: string;
  placeholder?: string;
  required?: boolean;
  default?: unknown;
  hidden?: boolean;
}
export interface TriggerDef {
  node: string;
  kind: "webhook" | "schedule" | "manual" | "telegram" | "form";
  path?: string;
  method?: string;
  responseMode?: string;
  responseData?: string;
  responseCode?: number;
  crons?: string[];
  fields?: FieldDef[];
}
export interface NodeDef {
  type: string;
  run: (ctx: Ctx) => Promise<Item[][]> | Item[][];
  disabled?: boolean;
  onError?: "continue";
  alwaysOutputData?: boolean;
  todo?: string;
}
export interface WorkflowDef {
  name: string;
  triggers: TriggerDef[];
  nodes: Record<string, NodeDef>;
  connections: Record<string, { node: string; index: number }[][]>;
}
export const defineWorkflow = (w: WorkflowDef) => w;

export interface StepRecord {
  node: string;
  type: string;
  status: "running" | "success" | "error" | "todo";
  startedAt: string;
  ms: number;
  items: number;
  runIndex: number;
  output?: Json;
  error?: string;
}
export interface WebhookResponse {
  kind: "json" | "text" | "none" | "redirect";
  body?: unknown;
  status?: number;
  headers?: Record<string, unknown>;
}
export interface RunRecord {
  id: string;
  workflow: string;
  trigger: string;
  mode: string;
  status: "running" | "success" | "error";
  startedAt: string;
  finishedAt?: string;
  ms?: number;
  input?: Json;
  steps: StepRecord[];
  result?: Json;
  error?: string;
  logs: string[];
}
export interface RunOptions {
  trigger?: string;
  items?: Item[];
  config?: Record<string, unknown>;
  mode?: string;
  onUpdate?: (r: RunRecord) => void;
  maxSteps?: number;
}
export interface RunResult {
  record: RunRecord;
  response?: WebhookResponse;
  items: Item[];
}

class RunState {
  outputs = new Map<string, Item[]>();
  runCounts = new Map<string, number>();
  nodeState = new Map<string, any>();
  response?: WebhookResponse;
  last: Item[] = [];
  constructor(public wf: WorkflowDef, public record: RunRecord, public config: Record<string, unknown>) {}
}

const fmt = (v: unknown) => (typeof v === "string" ? v : (() => { try { return JSON.stringify(v); } catch { return String(v); } })());

function toItems(r: unknown): Item[] {
  if (r === undefined || r === null) return [];
  const arr = Array.isArray(r) ? r : [r];
  return arr.map((x) => {
    if (x && typeof x === "object" && !Array.isArray(x) && "json" in x && Object.keys(x).every((k) => ["json", "binary", "pairedItem", "index", "error"].includes(k))) return x as Item;
    if (x === null || typeof x !== "object" || Array.isArray(x)) return { json: { value: x } };
    return { json: x };
  });
}

export class Ctx {
  private prevLogs: string[];
  constructor(private state: RunState, public node: string, public inputs: Item[][], public runIndex: number) {
    this.prevLogs = state.record.logs;
  }
  get input(): Item[] {
    return this.inputs[0] ?? [];
  }
  get config() {
    return this.state.config;
  }
  log(...a: unknown[]) {
    const line = "[" + this.node + "] " + a.map(fmt).join(" ");
    this.prevLogs.push(line);
    if (process.env.N8N2APP_LOG !== "quiet") console.log(line);
  }
  private nodeAccessor(name: string, i: number) {
    const st = this.state;
    if (!st.outputs.has(name)) throw new Error('Referenced node "' + name + '" has not been executed yet');
    const out = st.outputs.get(name)!;
    const at = (j: number) => out[Math.min(j, out.length - 1)] ?? { json: {} };
    return {
      get item() { return at(i); },
      get json() { return at(i).json; },
      get binary() { return at(i).binary ?? {}; },
      get context() { return st.nodeState.get(name) ?? {}; },
      first: () => out[0] ?? { json: {} },
      last: () => out[out.length - 1] ?? { json: {} },
      all: () => out,
      itemMatching: (j: number) => at(j),
      isExecuted: true,
      params: {},
    };
  }
  scope(i: number, items = this.input) {
    const item = items[i] ?? items[0] ?? { json: {} };
    const st = this.state;
    const $ = (name: string) => this.nodeAccessor(name, i);
    const $node = new Proxy({} as Record<string, any>, {
      get: (_t, k) => {
        if (typeof k !== "string") return undefined;
        if (!st.outputs.has(k)) return { json: {}, context: st.nodeState.get(k) ?? {} };
        return $(k);
      },
    });
    const logger = { log: (...a: unknown[]) => this.log(...a), info: (...a: unknown[]) => this.log(...a), warn: (...a: unknown[]) => this.log("WARN", ...a), error: (...a: unknown[]) => this.log("ERROR", ...a), debug: (...a: unknown[]) => this.log(...a) };
    return {
      $json: item.json,
      $binary: item.binary ?? {},
      $input: { item, all: () => items, first: () => items[0] ?? { json: {} }, last: () => items[items.length - 1] ?? { json: {} }, params: {}, context: {} },
      $,
      $node,
      $now: DateTime.now(),
      $today: DateTime.now().startOf("day"),
      $env: process.env,
      $vars: st.config,
      $config: st.config,
      $execution: { id: st.record.id, mode: st.record.mode === "manual" ? "manual" : "production", resumeUrl: "" },
      $workflow: { id: st.wf.name, name: st.wf.name, active: true },
      $itemIndex: i,
      $runIndex: this.runIndex,
      $items: (name?: string) => (name ? $(name).all() : items),
      $prevNode: { name: "" },
      DateTime,
      items,
      item: item.json,
      console: logger,
    };
  }
  /** Run once per input item. Return an object (one item), an array (many items) or nothing. */
  async each(fn: (s: ReturnType<Ctx["scope"]>) => unknown): Promise<Item[][]> {
    const out: Item[] = [];
    for (let i = 0; i < this.input.length; i++) {
      const r = await fn(this.scope(i));
      for (const it of toItems(r === undefined ? { success: true } : r)) out.push({ ...it, pairedItem: { item: i } });
    }
    return [out];
  }
  /** Route each item to an output index (-1 drops it). */
  async route(outputs: number, fn: (s: ReturnType<Ctx["scope"]>) => number | number[] | Promise<number | number[]>): Promise<Item[][]> {
    const outs: Item[][] = Array.from({ length: outputs }, () => []);
    for (let i = 0; i < this.input.length; i++) {
      const r = await fn(this.scope(i));
      for (const k of ([] as number[]).concat(r)) if (k >= 0 && k < outputs) outs[k].push(this.input[i]);
    }
    return outs;
  }
  /** n8n Code / Function nodes */
  async code(mode: string, fn: (s: any) => unknown): Promise<Item[][]> {
    const items = clone(this.input);
    if (mode === "runOnceForEachItem" || mode === "legacyItem") {
      const out: Item[] = [];
      for (let i = 0; i < items.length; i++) {
        const s = this.scope(i, items);
        const r = await fn(s);
        if (mode === "legacyItem") out.push({ json: (r as any) ?? s.item });
        else out.push(...toItems(r));
      }
      return [out];
    }
    const r = await fn(this.scope(0, items));
    return [toItems(r)];
  }
  async first<T>(fn: (s: ReturnType<Ctx["scope"]>) => T | Promise<T>): Promise<T> {
    return fn(this.scope(0));
  }
  async respond(fn: (s: ReturnType<Ctx["scope"]>) => WebhookResponse | Promise<WebhookResponse>): Promise<Item[][]> {
    this.state.response = await fn(this.scope(0));
    return [this.input];
  }
  /** Split in Batches / Loop Over Items */
  batches(size: number, v3: boolean): Item[][] {
    const n = Math.max(1, Number(size) || 1);
    const st = this.state.nodeState.get(this.node) ?? { active: false, queue: [] as Item[], done: [] as Item[] };
    if (!st.active) {
      st.active = true;
      st.queue = [...this.input];
      st.done = [];
    } else st.done.push(...this.input);
    this.state.nodeState.set(this.node, st);
    if (st.queue.length) {
      const batch = st.queue.splice(0, n);
      st.noItemsLeft = st.queue.length === 0;
      st.currentRunIndex = this.runIndex;
      return v3 ? [[], batch] : [batch];
    }
    st.active = false;
    st.noItemsLeft = true;
    return v3 ? [st.done, []] : [[]];
  }
  async wait(fn: (s: ReturnType<Ctx["scope"]>) => Promise<[unknown, unknown]>): Promise<Item[][]> {
    const [amount, unit] = await fn(this.scope(0));
    const mult: Record<string, number> = { seconds: 1e3, minutes: 6e4, hours: 36e5, days: 864e5 };
    const ms = Number(amount) * (mult[String(unit)] ?? 1e3);
    const max = Number(process.env.N8N2APP_MAX_WAIT_MS ?? Infinity);
    await sleep(Math.max(0, Math.min(ms, max)));
    return [this.input];
  }
  async waitUntil(fn: (s: ReturnType<Ctx["scope"]>) => Promise<unknown>): Promise<Item[][]> {
    const at = +new Date((await fn(this.scope(0))) as any);
    const max = Number(process.env.N8N2APP_MAX_WAIT_MS ?? Infinity);
    await sleep(Math.max(0, Math.min(at - Date.now(), max)));
    return [this.input];
  }
  /** Placeholder for nodes n8n2app could not convert: passes items through. */
  todo(reason: string): Item[][] {
    this.log("TODO: " + reason + " - passing items through unchanged");
    return [this.input];
  }
}

function preview(out: Item[][]): Json {
  const j = out.length <= 1 ? (out[0] ?? []).map((i) => i.json) : Object.fromEntries(out.map((o, i) => ["output " + i, o.map((x) => x.json)]));
  try {
    const s = JSON.stringify(j);
    if (s.length > 200_000) return { truncated: true, preview: s.slice(0, 5000) };
    return JSON.parse(s);
  } catch {
    return { unserializable: true };
  }
}

export const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/**
 * Execute a workflow. Returns immediately with a live record; await done for the result.
 * Never rejects: failures end up in record.status / record.error.
 */
export function runWorkflow(wf: WorkflowDef, opts: RunOptions = {}): { record: RunRecord; done: Promise<RunResult> } {
  const trigger = opts.trigger ?? wf.triggers[0]?.node ?? Object.keys(wf.nodes)[0];
  const items = opts.items ?? [{ json: {} }];
  const record: RunRecord = {
    id: newId(), workflow: wf.name, trigger, mode: opts.mode ?? "manual", status: "running",
    startedAt: new Date().toISOString(), input: items.map((i) => i.json), steps: [], logs: [],
  };
  const state = new RunState(wf, record, opts.config ?? {});
  const notify = () => opts.onUpdate?.(record);
  const t0 = Date.now();

  const inputsCount = new Map<string, number>();
  for (const outs of Object.values(wf.connections)) for (const l of outs) for (const t of l ?? []) {
    inputsCount.set(t.node, Math.max(inputsCount.get(t.node) ?? 1, t.index + 1));
  }

  const done = (async (): Promise<RunResult> => {
    const queue: { node: string; inputs: Item[][] }[] = [{ node: trigger, inputs: [items] }];
    const pending = new Map<string, (Item[] | undefined)[]>();
    const deliver = (node: string, index: number, its: Item[]) => {
      const n = inputsCount.get(node) ?? 1;
      if (n <= 1) return void queue.push({ node, inputs: [its] });
      const buf = pending.get(node) ?? new Array<Item[] | undefined>(n).fill(undefined);
      buf[index] = [...(buf[index] ?? []), ...its];
      pending.set(node, buf);
      if (buf.every((b) => b !== undefined)) {
        pending.delete(node);
        queue.push({ node, inputs: buf as Item[][] });
      }
    };
    const maxSteps = opts.maxSteps ?? Number(process.env.N8N2APP_MAX_STEPS ?? 5000);
    let count = 0;
    try {
      while (queue.length || pending.size) {
        if (!queue.length) {
          const [node, buf] = pending.entries().next().value as [string, (Item[] | undefined)[]];
          pending.delete(node);
          queue.push({ node, inputs: buf.map((b) => b ?? []) });
        }
        const job = queue.shift()!;
        const def = wf.nodes[job.node];
        if (!def) continue;
        if (++count > maxSteps) throw new Error("Stopped after " + maxSteps + " steps - is there an infinite loop?");
        const runIndex = state.runCounts.get(job.node) ?? 0;
        state.runCounts.set(job.node, runIndex + 1);
        const step: StepRecord = { node: job.node, type: def.type, status: "running", startedAt: new Date().toISOString(), ms: 0, items: 0, runIndex };
        record.steps.push(step);
        notify();
        const s0 = performance.now();
        let out: Item[][];
        try {
          if (def.disabled) out = [job.inputs[0] ?? []];
          else out = await def.run(new Ctx(state, job.node, job.inputs, runIndex));
          if (!Array.isArray(out)) out = [toItems(out)];
          out = out.map((o) => (Array.isArray(o) ? toItems(o) : []));
          if (def.alwaysOutputData && out.every((o) => !o.length)) out = [[{ json: {} }]];
          step.status = def.todo ? "todo" : "success";
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          step.status = "error";
          step.error = msg;
          step.ms = Math.round(performance.now() - s0);
          if (def.onError !== "continue") throw Object.assign(new Error(msg), { node: job.node });
          out = [job.inputs[0]?.length ? job.inputs[0].map((i) => ({ json: { ...i.json, error: msg } })) : [{ json: { error: msg } }]];
        }
        step.ms = Math.round(performance.now() - s0);
        const main = out.find((o) => o.length) ?? [];
        state.outputs.set(job.node, main);
        if (main.length) state.last = main;
        step.items = out.reduce((a, o) => a + o.length, 0);
        step.output = preview(out);
        notify();
        const conns = wf.connections[job.node] ?? [];
        out.forEach((its, o) => {
          if (its.length) for (const t of conns[o] ?? []) deliver(t.node, t.index, its);
        });
      }
      record.status = "success";
    } catch (e) {
      record.status = "error";
      const node = (e as any)?.node;
      record.error = (node ? node + ": " : "") + (e instanceof Error ? e.message : String(e));
    }
    record.finishedAt = new Date().toISOString();
    record.ms = Date.now() - t0;
    record.result = state.response && state.response.kind !== "none" ? state.response.body : state.last.map((i) => i.json);
    notify();
    return { record, response: state.response, items: state.last };
  })();
  return { record, done };
}
