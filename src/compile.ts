import type { N8nNode, N8nWorkflow } from "./schema.js";
import { compileValue, configRewriter, collectExpressions } from "./expressions.js";
import { detectConfigNodes, setFields, setKeepsInput, type HoistedNode } from "./hoist.js";
import { inferWebhookFields, guessType, type FormField } from "./fields.js";
import { envName, get, isRL, shortType, slug, titleCase } from "./util.js";

export interface EnvVar {
  name: string;
  description: string;
  required: boolean;
  secret?: boolean;
}
export type TriggerKind = "webhook" | "schedule" | "manual" | "telegram" | "form";
export interface TriggerInfo {
  node: string;
  kind: TriggerKind;
  path?: string;
  method?: string;
  responseMode?: string;
  responseData?: string;
  responseCode?: number;
  crons?: string[];
  fields?: FormField[];
}
export type NodeStatus = "converted" | "trigger" | "todo" | "inlined" | "hoisted";
export interface NodeReport {
  name: string;
  type: string;
  status: NodeStatus;
  note?: string;
}
export interface CompileResult {
  name: string;
  code: string;
  triggers: TriggerInfo[];
  nodes: NodeReport[];
  env: EnvVar[];
  hoisted: HoistedNode[];
  variables: Record<string, unknown>;
  warnings: string[];
  coverage: number;
}

const TODO = Symbol("todo");
type Todo = { [TODO]: true; reason: string };
const todo = (reason: string): Todo => ({ [TODO]: true, reason });

const BT = "\x60";
const key = (k: string) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));
const indent = (s: string, n: number) => s.split("\n").map((l) => (l.trim() ? " ".repeat(n) + l : l)).join("\n");

export const CODE_SCOPE =
  "$input, $json, $, $node, $now, $today, $env, $vars, $config, $execution, $workflow, $itemIndex, $runIndex, $binary, $items, $prevNode, DateTime, items, item, console";

class Ctx {
  env = new Map<string, EnvVar>();
  imports = new Set<string>(["defineWorkflow", "$str", "env"]);
  warnings: string[] = [];
  inlined = new Set<string>();
  constructor(public wf: N8nWorkflow, public rewrite: (c: string) => string) {}
  addEnv(v: EnvVar) {
    const cur = this.env.get(v.name);
    if (cur) cur.description = cur.description.includes(v.description) ? cur.description : cur.description + "; " + v.description;
    else this.env.set(v.name, { ...v });
  }
  /** Sub-nodes (LangChain) connected into a node via ai_* connections. */
  subNodes(target: string): N8nNode[] {
    const out: N8nNode[] = [];
    for (const [from, outs] of Object.entries(this.wf.connections ?? {})) {
      for (const [type, lists] of Object.entries(outs)) {
        if (type === "main") continue;
        for (const l of lists ?? []) for (const t of l ?? []) if (t.node === target) {
          const n = this.wf.nodes.find((x) => x.name === from);
          if (n) out.push(Object.assign(n, { __conn: type }));
        }
      }
    }
    return out;
  }
}

class NodeGen {
  uses = new Set<string>();
  notes: string[] = [];
  constructor(public node: N8nNode, public ctx: Ctx) {}
  get params(): Record<string, any> {
    return this.node.parameters ?? {};
  }
  get version() {
    return this.node.typeVersion ?? 1;
  }
  raw(path: string) {
    return get(this.params, path);
  }
  use(...names: string[]) {
    names.forEach((n) => this.uses.add(n));
  }
  imp(...names: string[]) {
    names.forEach((n) => this.ctx.imports.add(n));
  }
  /** TS code for any parameter value (expressions compiled). */
  v(value: unknown): string {
    if (value === undefined) return "undefined";
    if (typeof value === "string") {
      const c = compileValue(value, this.ctx.rewrite);
      c.uses.forEach((u) => this.uses.add(u));
      return c.code;
    }
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (isRL(value)) return this.v(value.value);
    if (Array.isArray(value)) return "[" + value.map((x) => this.v(x)).join(", ") + "]";
    const entries = Object.entries(value).filter(([, x]) => x !== undefined);
    if (!entries.length) return "{}";
    return "{ " + entries.map(([k, x]) => key(k) + ": " + this.v(x)).join(", ") + " }";
  }
  p(path: string, fallback?: unknown): string {
    const r = this.raw(path);
    return r === undefined || r === "" ? this.v(fallback) : this.v(r);
  }
  /** name/value pair list -> object literal */
  kv(list: any[] | undefined, nk = "name", vk = "value"): string {
    if (!Array.isArray(list) || !list.length) return "{}";
    const parts = list
      .filter((x) => x && x[nk] !== undefined && x[nk] !== "")
      .map((x) => {
        const name = x[nk];
        const k = typeof name === "string" && name.startsWith("=") ? "[" + this.v(name) + "]" : key(String(name));
        return k + ": " + this.v(x[vk] ?? "");
      });
    return "{ " + parts.join(", ") + " }";
  }
  env(name: string, description: string, required = true, secret = true): string {
    this.ctx.addEnv({ name, description, required, secret });
    return "env(" + JSON.stringify(name) + ")";
  }
  warn(msg: string) {
    this.notes.push(msg);
    this.ctx.warnings.push(this.node.name + ": " + msg);
  }
  args(): string {
    return this.uses.size ? "{ " + [...this.uses].join(", ") + " }" : "_";
  }
  /** One call per input item; whatever it returns becomes the output item(s). */
  each(call: string): string {
    return "(ctx) => ctx.each(async (" + this.args() + ") => " + call + ")";
  }
  route(outputs: number, expr: string): string {
    return "(ctx) => ctx.route(" + outputs + ", async (" + this.args() + ") => " + expr + ")";
  }
  cred(type: string): string | undefined {
    return (this.node.credentials as any)?.[type]?.name;
  }
}

/* ---------- triggers ---------- */

export function scheduleCrons(n: N8nNode): string[] {
  const p: any = n.parameters ?? {};
  if (n.type === "n8n-nodes-base.cron") {
    const items: any[] = p.triggerTimes?.item ?? [{ mode: "everyDay" }];
    return items.map((t) => {
      const m = t.minute ?? 0, h = t.hour ?? 14;
      switch (t.mode) {
        case "everyMinute": return "* * * * *";
        case "everyHour": return m + " * * * *";
        case "everyWeek": return m + " " + h + " * * " + (t.weekday ?? 1);
        case "everyMonth": return m + " " + h + " " + (t.dayOfMonth ?? 1) + " * *";
        case "everyX": return t.unit === "hours" ? "0 */" + (t.value ?? 2) + " * * *" : "*/" + (t.value ?? 2) + " * * * *";
        case "custom": return String(t.cronExpression ?? "* * * * *");
        default: return m + " " + h + " * * *";
      }
    });
  }
  const intervals: any[] = p.rule?.interval ?? [{ field: "days" }];
  return intervals.map((r) => {
    const m = r.triggerAtMinute ?? 0, h = r.triggerAtHour ?? 0;
    switch (r.field) {
      case "seconds": return "*/" + (r.secondsInterval ?? 30) + " * * * * *";
      case "minutes": return "*/" + (r.minutesInterval ?? 5) + " * * * *";
      case "hours": return m + " */" + (r.hoursInterval ?? 1) + " * * *";
      case "weeks": return m + " " + h + " * * " + ([].concat(r.triggerAtDay ?? [0]) as number[]).join(",");
      case "months": return m + " " + h + " " + (r.triggerAtDayOfMonth ?? 1) + " */" + (r.monthsInterval ?? 1) + " *";
      case "cronExpression": return String(r.expression ?? "0 * * * *");
      default: return m + " " + h + " " + ((r.daysInterval ?? 1) > 1 ? "*/" + r.daysInterval : "*") + " * *";
    }
  });
}

function triggerInfo(n: N8nNode, wf: N8nWorkflow): TriggerInfo | null {
  const p: any = n.parameters ?? {};
  const t = n.type;
  const cleanPath = (s: unknown) => String(s ?? "").replace(/^\/+|\/+$/g, "");
  if (t === "n8n-nodes-base.webhook") {
    return {
      node: n.name, kind: "webhook",
      path: cleanPath(p.path) || n.webhookId || slug(n.name),
      method: String(p.httpMethod ?? "GET").toUpperCase(),
      responseMode: p.responseMode ?? "onReceived",
      responseData: p.responseData ?? "firstEntryJson",
      responseCode: p.options?.responseCode ?? p.responseCode,
      fields: inferWebhookFields(wf, n.name),
    };
  }
  if (t === "n8n-nodes-base.formTrigger") {
    const fields: FormField[] = (p.formFields?.values ?? []).map((f: any) => ({
      name: String(f.fieldLabel), in: "body" as const, label: String(f.fieldLabel),
      type: ({ number: "number", email: "email", textarea: "textarea", date: "date" } as any)[f.fieldType] ?? guessType(String(f.fieldLabel)),
      required: !!f.requiredField, placeholder: f.placeholder,
    }));
    return { node: n.name, kind: "form", path: cleanPath(p.path) || n.webhookId || slug(n.name), method: "POST", responseMode: p.responseMode ?? "onReceived", fields };
  }
  if (t === "n8n-nodes-base.scheduleTrigger" || t === "n8n-nodes-base.cron") return { node: n.name, kind: "schedule", crons: scheduleCrons(n) };
  if (t === "n8n-nodes-base.telegramTrigger") {
    return {
      node: n.name, kind: "telegram", path: "telegram/" + slug(n.name), method: "POST", responseMode: "onReceived",
      fields: [
        { name: "text", in: "body", label: "Message text", type: "textarea", placeholder: "/start" },
        { name: "chatId", in: "body", label: "Chat ID", type: "number", placeholder: "123456789" },
      ],
    };
  }
  if (["n8n-nodes-base.manualTrigger", "n8n-nodes-base.start", "n8n-nodes-base.executeWorkflowTrigger", "@n8n/n8n-nodes-langchain.chatTrigger"].includes(t)) {
    const fields: FormField[] | undefined = t.endsWith("chatTrigger") ? [{ name: "chatInput", in: "body", label: "Message", type: "textarea" }] : undefined;
    return { node: n.name, kind: "manual", fields };
  }
  return null;
}

const isTriggerType = (t: string) => /trigger$/i.test(t) || ["n8n-nodes-base.webhook", "n8n-nodes-base.start", "n8n-nodes-base.cron"].includes(t);

/* ---------- conditions ---------- */

const V1_OPS: Record<string, string> = {
  equal: "equals", notEqual: "notEquals", smaller: "lt", smallerEqual: "lte", larger: "gt", largerEqual: "gte",
  isEmpty: "empty", isNotEmpty: "notEmpty", regex: "regex", notRegex: "notRegex", contains: "contains",
  notContains: "notContains", startsWith: "startsWith", notStartsWith: "notStartsWith", endsWith: "endsWith", notEndsWith: "notEndsWith",
};

function condV2(g: NodeGen, c: any, ignoreCase = false): string {
  const list: any[] = c?.conditions ?? [];
  const comb = c?.combinator ?? "and";
  const ic = ignoreCase || c?.options?.caseSensitive === false;
  const rows = list.map((x) => "[" + g.v(x.leftValue ?? "") + ", " + JSON.stringify(x.operator?.operation ?? "equals") + ", " + g.v(x.rightValue ?? "") + ", " + JSON.stringify(x.operator?.type ?? "string") + "]");
  return "cond(" + JSON.stringify(comb) + ", [" + rows.join(", ") + "]" + (ic ? ", true" : "") + ")";
}

function condV1(g: NodeGen, c: any, combine: string): string {
  const rows: string[] = [];
  for (const type of ["string", "number", "boolean", "dateTime"]) {
    for (const x of c?.[type] ?? []) {
      const op = type === "dateTime" ? (x.operation === "before" ? "before" : "after") : V1_OPS[x.operation ?? "equal"] ?? x.operation;
      rows.push("[" + g.v(x.value1 ?? "") + ", " + JSON.stringify(op) + ", " + g.v(x.value2 ?? "") + ", " + JSON.stringify(type) + "]");
    }
  }
  return "cond(" + JSON.stringify(combine === "any" ? "or" : "and") + ", [" + rows.join(", ") + "])";
}

const conditions = (g: NodeGen, c: any) =>
  Array.isArray(c?.conditions) ? condV2(g, c, g.params.options?.ignoreCase) : condV1(g, c, g.params.combineOperation ?? "all");

/* ---------- converters ---------- */

type Converter = (g: NodeGen) => string | Todo;
const B = "n8n-nodes-base.";
const L = "@n8n/n8n-nodes-langchain.";

function httpAuth(g: NodeGen): string | undefined {
  const p = g.params;
  const legacy: Record<string, string> = { headerAuth: "httpHeaderAuth", basicAuth: "httpBasicAuth", queryAuth: "httpQueryAuth" };
  let kind: string | undefined;
  if (p.authentication === "genericCredentialType") kind = p.genericAuthType;
  else if (legacy[p.authentication]) kind = legacy[p.authentication];
  if (kind) {
    const pfx = envName(g.cred(kind) ?? g.node.name).slice(0, 40);
    const what = "HTTP auth for \"" + g.node.name + "\"";
    switch (kind) {
      case "httpHeaderAuth":
        return "{ type: \"header\", name: " + g.env(pfx + "_HEADER_NAME", what + " (header name, default Authorization)", false, false) + " || \"Authorization\", value: " + g.env(pfx + "_HEADER_VALUE", what) + " }";
      case "httpBearerAuth":
        return "{ type: \"bearer\", token: " + g.env(pfx + "_TOKEN", what) + " }";
      case "httpBasicAuth":
        return "{ type: \"basic\", user: " + g.env(pfx + "_USER", what, true, false) + ", password: " + g.env(pfx + "_PASSWORD", what) + " }";
      case "httpQueryAuth":
        return "{ type: \"query\", name: " + g.env(pfx + "_QUERY_NAME", what, true, false) + ", value: " + g.env(pfx + "_QUERY_VALUE", what) + " }";
      default:
        g.warn("auth type " + kind + " mapped to a bearer token");
        return "{ type: \"bearer\", token: " + g.env(pfx + "_TOKEN", what) + " }";
    }
  }
  if (p.authentication === "predefinedCredentialType" && p.nodeCredentialType) {
    const pfx = envName(String(p.nodeCredentialType).replace(/(OAuth2)?Api$/, ""));
    g.warn("credential \"" + p.nodeCredentialType + "\" mapped to a bearer token in " + pfx + "_TOKEN");
    return "{ type: \"bearer\", token: " + g.env(pfx + "_TOKEN", "API token for \"" + g.node.name + "\"") + " }";
  }
  return undefined;
}

const parseJ = (g: NodeGen, path: string, fb = "{}") => {
  g.imp("parseJson");
  return "parseJson(" + g.p(path, fb) + ")";
};

const C: Record<string, Converter> = {
  [B + "noOp"]: () => "(ctx) => [ctx.input]",

  [B + "httpRequest"]: (g) => {
    const p = g.params;
    const parts: string[] = [];
    if (g.version >= 3) {
      parts.push("method: " + g.p("method", "GET"), "url: " + g.p("url", ""));
      if (p.sendQuery) parts.push("query: " + (p.specifyQuery === "json" ? parseJ(g, "jsonQuery") : g.kv(p.queryParameters?.parameters)));
      if (p.sendHeaders) parts.push("headers: " + (p.specifyHeaders === "json" ? parseJ(g, "jsonHeaders") : g.kv(p.headerParameters?.parameters)));
      if (p.sendBody) {
        const ct = p.contentType ?? "json";
        if (ct === "raw") parts.push("body: " + g.p("body", ""), "contentType: " + g.p("rawContentType", "text/plain"), "bodyType: \"raw\"");
        else if (ct === "binaryData") g.warn("binary request bodies are not supported; sending JSON instead");
        else {
          parts.push("body: " + (p.specifyBody === "json" ? parseJ(g, "jsonBody") : g.kv(p.bodyParameters?.parameters)));
          parts.push("bodyType: " + JSON.stringify(ct === "form-urlencoded" ? "form" : ct === "multipart-form-data" ? "multipart" : "json"));
        }
      }
      const rf = p.options?.response?.response?.responseFormat;
      if (rf && rf !== "autodetect") parts.push("responseFormat: " + JSON.stringify(rf === "file" ? "text" : rf));
      if (rf === "file") g.warn("file responses are returned as text");
      if (p.options?.response?.response?.fullResponse) parts.push("fullResponse: true");
    } else {
      parts.push("method: " + g.p("requestMethod", "GET"), "url: " + g.p("url", ""));
      if (p.jsonParameters) {
        if (p.bodyParametersJson) parts.push("body: " + parseJ(g, "bodyParametersJson"), "bodyType: \"json\"");
        if (p.queryParametersJson) parts.push("query: " + parseJ(g, "queryParametersJson"));
        if (p.headerParametersJson) parts.push("headers: " + parseJ(g, "headerParametersJson"));
      } else {
        if (p.bodyParametersUi?.parameter) parts.push("body: " + g.kv(p.bodyParametersUi.parameter), "bodyType: \"json\"");
        if (p.queryParametersUi?.parameter) parts.push("query: " + g.kv(p.queryParametersUi.parameter));
        if (p.headerParametersUi?.parameter) parts.push("headers: " + g.kv(p.headerParametersUi.parameter));
      }
      if (p.responseFormat === "string") parts.push("responseFormat: \"text\"");
    }
    const t = p.options?.timeout;
    if (typeof t === "number") parts.push("timeout: " + t);
    const auth = httpAuth(g);
    if (auth) parts.push("auth: " + auth);
    g.imp("http");
    return g.each("http({ " + parts.join(", ") + " })");
  },

  [B + "code"]: (g) => {
    const lang = g.params.language ?? "javaScript";
    if (lang !== "javaScript") return todo("Python Code nodes are not supported yet - port this step to JavaScript");
    const mode = g.params.mode ?? "runOnceForAllItems";
    const code = g.ctx.rewrite(String(g.params.jsCode ?? "return $input.all();"));
    return "(ctx) => ctx.code(" + JSON.stringify(mode) + ", async ({ " + CODE_SCOPE + " }) => {\n        // ---- n8n code ----\n        {\n" + indent(code, 10) + "\n        }\n      })";
  },
  [B + "function"]: (g) => {
    const code = g.ctx.rewrite(String(g.params.functionCode ?? "return items;"));
    return "(ctx) => ctx.code(\"legacyAll\", async ({ " + CODE_SCOPE + " }) => {\n        // ---- n8n code ----\n        {\n" + indent(code, 10) + "\n        }\n      })";
  },
  [B + "functionItem"]: (g) => {
    const code = g.ctx.rewrite(String(g.params.functionCode ?? "return item;"));
    return "(ctx) => ctx.code(\"legacyItem\", async ({ " + CODE_SCOPE + " }) => {\n        // ---- n8n code ----\n        {\n" + indent(code, 10) + "\n        }\n      })";
  },

  [B + "if"]: (g) => {
    g.imp("cond");
    const expr = conditions(g, g.params.conditions);
    return g.route(2, expr + " ? 0 : 1");
  },
  [B + "filter"]: (g) => {
    g.imp("cond");
    const expr = conditions(g, g.params.conditions);
    return g.route(1, expr + " ? 0 : -1");
  },
  [B + "switch"]: (g) => {
    const p = g.params;
    g.imp("cond", "switchRoute");
    if (p.mode === "expression") return g.route(p.numberOutputs ?? 4, "Number(" + g.p("output", 0) + ")");
    if (g.version >= 3) {
      const rules: any[] = p.rules?.values ?? [];
      const fb = p.options?.fallbackOutput;
      const fallback = fb === "extra" ? rules.length : typeof fb === "number" ? fb : -1;
      const tests = rules.map((r, i) => "[() => " + condV2(g, r.conditions, p.options?.ignoreCase) + ", " + i + "]");
      const outs = rules.length + (fb === "extra" ? 1 : 0);
      return g.route(Math.max(outs, 1), "switchRoute([" + tests.join(", ") + "], " + fallback + ", " + !!p.options?.allMatchingOutputs + ")");
    }
    const type = p.dataType ?? "number";
    const rules: any[] = p.rules?.rules ?? [];
    const tests = rules.map((r) => "[() => cond(\"and\", [[" + g.p("value1", "") + ", " + JSON.stringify(V1_OPS[r.operation ?? "equal"] ?? r.operation) + ", " + g.v(r.value2 ?? "") + ", " + JSON.stringify(type) + "]]), " + (r.output ?? 0) + "]");
    const fallback = p.fallbackOutput ?? -1;
    const outs = Math.max(4, ...rules.map((r) => (r.output ?? 0) + 1), fallback + 1);
    return g.route(outs, "switchRoute([" + tests.join(", ") + "], " + fallback + ", false)");
  },

  [B + "set"]: (g) => {
    g.imp("setFields");
    const keep = setKeepsInput(g.node);
    const fields = setFields(g.node);
    const dot = g.params.options?.dotNotation !== false;
    if (fields === null) {
      g.imp("parseJson");
      g.use("$json");
      return g.each("setFields(" + (keep ? "$json" : "{}") + ", parseJson(" + g.p("jsonOutput", "{}") + "), " + dot + ")");
    }
    const vals = fields.filter((f) => f.name).map((f) => {
      let c = g.v(f.value);
      if (f.type === "number") {
        if (typeof f.value === "number" || (typeof f.value === "string" && !f.value.startsWith("=") && f.value.trim() !== "" && !isNaN(Number(f.value)))) c = String(Number(f.value));
        else { g.imp("toNumber"); c = "toNumber(" + c + ")"; }
      }
      else if (f.type === "boolean") { g.imp("toBool"); c = "toBool(" + c + ")"; }
      else if (f.type === "object" || f.type === "array" || f.type === "json") { g.imp("parseJson"); c = "parseJson(" + c + ")"; }
      return key(f.name) + ": " + c;
    });
    if (keep) g.use("$json");
    return g.each("setFields(" + (keep ? "$json" : "{}") + ", { " + vals.join(", ") + " }, " + dot + ")");
  },

  [B + "merge"]: (g) => {
    const p = g.params;
    const v = g.version;
    const fieldsFrom = () => {
      if (p.fieldsToMatchString) return String(p.fieldsToMatchString).split(",").map((s) => s.trim()).filter(Boolean).map((f) => [f, f]);
      const list: any[] = p.mergeByFields?.values ?? [];
      return list.map((x) => [x.field1, x.field2]);
    };
    let o: Record<string, unknown> = { mode: "append" };
    const mode = p.mode ?? "append";
    if (v >= 2) {
      if (mode === "append") o = { mode: "append" };
      else if (mode === "chooseBranch") o = { mode: "choose", input: p.useDataOfInput ? Number(p.useDataOfInput) - 1 : p.output === "input2" ? 1 : 0, empty: p.output === "empty" };
      else if (mode === "combine" || mode === "combineByPosition" || mode === "combineByFields" || mode === "combineAll") {
        const by = mode !== "combine" ? mode : p.combineBy ?? (p.combinationMode === "mergeByPosition" ? "combineByPosition" : p.combinationMode === "multiplex" ? "combineAll" : "combineByFields");
        if (by === "combineByPosition" || by === "mergeByPosition") o = { mode: "position" };
        else if (by === "combineAll" || by === "multiplex") o = { mode: "all" };
        else o = { mode: "fields", fields: fieldsFrom(), join: p.joinMode ?? "keepMatches" };
      } else {
        g.warn("merge mode \"" + mode + "\" approximated as append");
      }
    } else {
      if (mode === "mergeByIndex") o = { mode: "position" };
      else if (mode === "mergeByKey" || mode === "keepKeyMatches") o = { mode: "fields", fields: [[p.propertyName1, p.propertyName2]], join: mode === "keepKeyMatches" ? "keepInput1" : "keepMatches" };
      else if (mode === "multiplex") o = { mode: "all" };
      else if (mode === "passThrough" || mode === "wait") o = { mode: "choose", input: p.output === "input2" ? 1 : 0 };
      else if (mode !== "append") g.warn("merge mode \"" + mode + "\" approximated as append");
    }
    g.imp("merge");
    return "(ctx) => [merge(ctx.inputs, " + JSON.stringify(o) + ")]";
  },

  [B + "splitInBatches"]: (g) => {
    const v3 = g.version >= 3;
    const size = g.params.batchSize ?? (v3 ? 1 : 10);
    return "(ctx) => ctx.batches(" + JSON.stringify(size) + ", " + v3 + ")";
  },

  [B + "wait"]: (g) => {
    const p = g.params;
    const resume = p.resume ?? "timeInterval";
    if (resume === "timeInterval") {
      const amount = g.p("amount", 1);
      const unit = g.p("unit", "hours");
      return "(ctx) => ctx.wait(async (" + g.args() + ") => [" + amount + ", " + unit + "])";
    }
    if (resume === "specificTime") {
      const at = g.p("dateTime", "");
      return "(ctx) => ctx.waitUntil(async (" + g.args() + ") => " + at + ")";
    }
    return todo("Wait \"" + resume + "\" (resume on webhook/form) is not supported - the step passes data through");
  },

  [B + "respondToWebhook"]: (g) => {
    const p = g.params;
    const w = p.respondWith ?? "firstIncomingItem";
    let kind = "json";
    let body = "undefined";
    if (w === "json") { g.imp("parseJson"); body = "parseJson(" + g.p("responseBody", "{}") + ")"; }
    else if (w === "text") { kind = "text"; body = g.p("responseBody", ""); }
    else if (w === "allIncomingItems") { g.use("$input"); body = "$input.all().map((i) => i.json)"; }
    else if (w === "firstIncomingItem") { g.use("$input"); body = "$input.first()?.json"; }
    else if (w === "noData") kind = "none";
    else if (w === "redirect") { kind = "redirect"; body = g.p("redirectURL", "/"); }
    else { g.warn("respondWith \"" + w + "\" sends the first item as JSON"); g.use("$input"); body = "$input.first()?.json"; }
    const status = p.options?.responseCode ?? (w === "redirect" ? 307 : 200);
    const headers = g.kv(p.options?.responseHeaders?.entries);
    return "(ctx) => ctx.respond(async (" + g.args() + ") => ({ kind: " + JSON.stringify(kind) + ", body: " + body + ", status: " + status + ", headers: " + headers + " }))";
  },

  [B + "limit"]: (g) => {
    const n = Number(g.params.maxItems ?? 1);
    return g.params.keep === "lastItems" ? "(ctx) => [ctx.input.slice(-" + n + ")]" : "(ctx) => [ctx.input.slice(0, " + n + ")]";
  },
  [B + "splitOut"]: (g) => {
    g.imp("splitOut");
    const field = String(g.params.fieldToSplitOut ?? "").split(",")[0].trim();
    return "(ctx) => [splitOut(ctx.input, " + JSON.stringify(field) + ", " + ((g.params.include ?? "noOtherFields") !== "noOtherFields") + ", " + JSON.stringify(g.params.options?.destinationFieldName ?? "") + ")]";
  },
  [B + "aggregate"]: (g) => {
    g.imp("aggregate");
    const p = g.params;
    const spec = p.aggregate === "aggregateAllItemData"
      ? { mode: "all", dest: p.destinationFieldName ?? "data" }
      : { mode: "fields", fields: (p.fieldsToAggregate?.fieldToAggregate ?? []).map((f: any) => ({ field: f.fieldToAggregate, out: f.renameField ? f.outputFieldName : f.fieldToAggregate })) };
    return "(ctx) => [aggregate(ctx.input, " + JSON.stringify(spec) + ")]";
  },
  [B + "sort"]: (g) => {
    const p = g.params;
    if (p.type && p.type !== "simple") return todo("sort type \"" + p.type + "\" is not supported yet");
    g.imp("sortItems");
    const fields = (p.sortFieldsUi?.sortField ?? []).map((f: any) => ({ field: f.fieldName, order: f.order ?? "ascending" }));
    return "(ctx) => [sortItems(ctx.input, " + JSON.stringify(fields) + ")]";
  },
  [B + "rssFeedRead"]: (g) => {
    g.imp("rss");
    return g.each("rss(" + g.p("url", "") + ")");
  },

  /* ---------- apps ---------- */

  [L + "openAi"]: (g) => {
    const p = g.params;
    const res = p.resource ?? "text";
    const op = p.operation ?? (res === "image" ? "generate" : "message");
    openaiEnv(g);
    if (res === "text" && op === "message") {
      const msgs = (p.messages?.values ?? []).map((m: any) => "{ role: " + JSON.stringify(m.role ?? "user") + ", content: " + g.v(m.content ?? "") + " }");
      const opts: string[] = ["model: " + (p.modelId !== undefined ? g.v(p.modelId) : "\"gpt-4o-mini\""), "messages: [" + msgs.join(", ") + "]"];
      if (p.jsonOutput) opts.push("json: true");
      if (p.simplify === false) opts.push("simplify: false");
      if (p.options?.temperature !== undefined) opts.push("temperature: " + g.v(p.options.temperature));
      if (p.options?.maxTokens !== undefined) opts.push("maxTokens: " + g.v(p.options.maxTokens));
      if (p.options?.systemMessage) opts.push("system: " + g.v(p.options.systemMessage));
      g.imp("openai");
      return g.each("openai.chat({ " + opts.join(", ") + " })");
    }
    if (res === "image" && op === "generate") {
      g.imp("openai");
      return g.each("openai.image({ model: " + g.p("model", "dall-e-3") + ", prompt: " + g.p("prompt", "") + " })");
    }
    return todo("OpenAI " + res + "/" + op + " is not supported yet");
  },
  [B + "openAi"]: (g) => {
    const p = g.params;
    const res = p.resource ?? "text";
    const op = p.operation ?? "complete";
    openaiEnv(g);
    g.imp("openai");
    if (res === "chat" && op === "complete") {
      const msgs = (p.prompt?.messages ?? []).map((m: any) => "{ role: " + JSON.stringify(m.role ?? "user") + ", content: " + g.v(m.content ?? "") + " }");
      return g.each("openai.chat({ model: " + g.p("chatModel", p.model ?? "gpt-4o-mini") + ", messages: [" + msgs.join(", ") + "] })");
    }
    if (res === "text" && op === "complete") {
      return g.each("openai.chat({ model: \"gpt-4o-mini\", messages: [{ role: \"user\", content: " + g.p("prompt", "") + " }], shape: \"text\" })");
    }
    if (res === "image") return g.each("openai.image({ model: \"dall-e-3\", prompt: " + g.p("prompt", "") + " })");
    return todo("OpenAI " + res + "/" + op + " is not supported yet");
  },
  [L + "chainLlm"]: (g) => llmNode(g, "text"),
  [L + "agent"]: (g) => llmNode(g, "output"),

  [B + "slack"]: (g) => {
    const p = g.params;
    const res = p.resource ?? "message";
    const op = p.operation ?? "post";
    if (res !== "message" || op !== "post") return todo("Slack " + res + "/" + op + " is not supported yet (only message/post)");
    g.env("SLACK_BOT_TOKEN", "Slack bot token (xoxb-...) with chat:write");
    const channel = g.version >= 2 ? (p.select === "user" ? g.p("user", "") : g.p("channelId", "")) : g.p("channel", "");
    const parts = ["channel: " + channel, "text: " + g.p("text", "")];
    if (p.messageType === "block" && p.blocksUi) parts.push("blocks: " + parseJ(g, "blocksUi", "[]"));
    const thread = p.otherOptions?.thread_ts?.replyValues?.thread_ts;
    if (thread) parts.push("thread_ts: " + g.v(thread));
    g.imp("slack");
    return g.each("slack.postMessage({ " + parts.join(", ") + " })");
  },

  [B + "gmail"]: (g) => {
    const p = g.params;
    const res = p.resource ?? "message";
    const op = p.operation ?? "send";
    if (res !== "message" || op !== "send") return todo("Gmail " + res + "/" + op + " is not supported yet (only message/send)");
    googleEnv(g);
    const html = (p.emailType ?? (g.version >= 2.1 ? "html" : "text")) === "html";
    const o = p.options ?? {};
    const parts = [
      "to: " + (g.version >= 2 ? g.p("sendTo", "") : g.v((p.toList ?? []).join(", "))),
      "subject: " + g.p("subject", ""),
      "body: " + g.p("message", ""),
      "html: " + html,
    ];
    if (o.ccList) parts.push("cc: " + g.v(o.ccList));
    if (o.bccList) parts.push("bcc: " + g.v(o.bccList));
    if (o.senderName) parts.push("fromName: " + g.v(o.senderName));
    if (o.replyTo) parts.push("replyTo: " + g.v(o.replyTo));
    g.imp("gmail");
    return g.each("gmail.send({ " + parts.join(", ") + " })");
  },

  [B + "googleSheets"]: (g) => {
    const p = g.params;
    googleEnv(g);
    g.imp("sheets");
    if (g.version < 4) {
      const op = p.operation ?? "read";
      const range = String(p.range ?? "Sheet1!A:Z");
      const sheet = "{ mode: \"name\", value: " + JSON.stringify(range.split("!")[0] || "Sheet1") + " }";
      if (op === "append") { g.use("$json"); return g.each("sheets.append({ spreadsheet: " + g.p("sheetId", "") + ", sheet: " + sheet + ", row: $json })"); }
      if (op === "read") return g.each("sheets.read({ spreadsheet: " + g.p("sheetId", "") + ", sheet: " + sheet + " })");
      return todo("Google Sheets (v" + g.version + ") " + op + " is not supported yet");
    }
    const op = p.operation ?? "read";
    const sn = p.sheetName ?? {};
    const sheet = "{ mode: " + JSON.stringify(sn.mode ?? "name") + ", value: " + g.v(isRL(sn) ? sn.value : sn) + ", name: " + JSON.stringify(sn.cachedResultName ?? null) + " }";
    const base = "spreadsheet: " + g.v(p.documentId ?? "") + ", sheet: " + sheet;
    const row = () => {
      if ((p.columns?.mappingMode ?? "autoMapInputData") === "defineBelow") {
        const v = p.columns?.value ?? {};
        return "{ " + Object.entries(v).map(([k, x]) => key(k) + ": " + g.v(x)).join(", ") + " }";
      }
      g.use("$json");
      return "$json";
    };
    if (op === "append") return g.each("sheets.append({ " + base + ", row: " + row() + " })");
    if (op === "appendOrUpdate" || op === "update") {
      const r = row();
      return g.each("sheets.upsert({ " + base + ", row: " + r + ", matchOn: " + JSON.stringify(p.columns?.matchingColumns ?? []) + ", insert: " + (op === "appendOrUpdate") + " })");
    }
    if (op === "read") return g.each("sheets.read({ " + base + " })");
    if (op === "clear") return g.each("sheets.clear({ " + base + " })");
    return todo("Google Sheets " + op + " is not supported yet");
  },

  [B + "telegram"]: (g) => {
    const p = g.params;
    const res = p.resource ?? "message";
    const op = p.operation ?? "sendMessage";
    g.env("TELEGRAM_BOT_TOKEN", "Telegram bot token from @BotFather");
    g.imp("telegram");
    const extra = g.v(p.additionalFields ?? {});
    if (res === "message" && op === "sendMessage") return g.each("telegram.call(\"sendMessage\", { chat_id: " + g.p("chatId", "") + ", text: " + g.p("text", "") + ", ...(" + extra + ") })");
    if (res === "message" && op === "sendPhoto" && !p.binaryData) return g.each("telegram.call(\"sendPhoto\", { chat_id: " + g.p("chatId", "") + ", photo: " + g.p("file", "") + ", ...(" + extra + ") })");
    if (res === "message" && op === "sendDocument" && !p.binaryData) return g.each("telegram.call(\"sendDocument\", { chat_id: " + g.p("chatId", "") + ", document: " + g.p("file", "") + ", ...(" + extra + ") })");
    if (res === "chat" && op === "sendChatAction") return g.each("telegram.call(\"sendChatAction\", { chat_id: " + g.p("chatId", "") + ", action: " + g.p("action", "typing") + " })");
    if (res === "callback" && (op === "answerQuery" || op === "answerInlineQuery")) return g.each("telegram.call(\"answerCallbackQuery\", { callback_query_id: " + g.p("queryId", "") + ", ...(" + extra + ") })");
    if (res === "message" && op === "editMessageText") return g.each("telegram.call(\"editMessageText\", { chat_id: " + g.p("chatId", "") + ", message_id: " + g.p("messageId", "") + ", text: " + g.p("text", "") + ", ...(" + extra + ") })");
    return todo("Telegram " + res + "/" + op + " is not supported yet");
  },

  [B + "airtable"]: (g) => {
    const p = g.params;
    g.env("AIRTABLE_TOKEN", "Airtable personal access token");
    g.imp("airtable");
    if (g.version >= 2) {
      const op = p.operation ?? "search";
      const base = "base: " + g.v(p.base ?? "") + ", table: " + g.v(p.table ?? "");
      const fields = () => {
        if ((p.columns?.mappingMode ?? "autoMapInputData") === "defineBelow") {
          const v = p.columns?.value ?? {};
          return "{ " + Object.entries(v).map(([k, x]) => key(k) + ": " + g.v(x)).join(", ") + " }";
        }
        g.use("$json");
        return "$json";
      };
      const tc = p.options?.typecast ? ", typecast: true" : "";
      if (op === "create") return g.each("airtable.create({ " + base + ", fields: " + fields() + tc + " })");
      if (op === "search") {
        const parts = [base];
        if (p.filterByFormula) parts.push("filterByFormula: " + g.v(p.filterByFormula));
        if (p.returnAll === false) parts.push("limit: " + (p.limit ?? 50));
        return g.each("airtable.search({ " + parts.join(", ") + " })");
      }
      if (op === "get") return g.each("airtable.get({ " + base + ", id: " + g.p("id", "") + " })");
      if (op === "deleteRecord") return g.each("airtable.remove({ " + base + ", id: " + g.p("id", "") + " })");
      if (op === "update" || op === "upsert") {
        const f = fields();
        return g.each("airtable.update({ " + base + ", fields: " + f + ", matchOn: " + JSON.stringify(p.columns?.matchingColumns ?? ["id"]) + ", upsert: " + (op === "upsert") + tc + " })");
      }
      return todo("Airtable " + op + " is not supported yet");
    }
    const op = p.operation ?? "read";
    const base = "base: " + g.v(p.application ?? ""), table = "table: " + g.v(p.table ?? "");
    if (op === "append") {
      let f = "$json";
      if (p.addAllFields === false) { g.use("$json"); g.imp("pick"); f = "pick($json, " + JSON.stringify(p.fields ?? []) + ")"; }
      else g.use("$json");
      return g.each("airtable.create({ " + base + ", " + table + ", fields: " + f + " })");
    }
    if (op === "list") return g.each("airtable.search({ " + base + ", " + table + (p.additionalOptions?.filterByFormula ? ", filterByFormula: " + g.v(p.additionalOptions.filterByFormula) : "") + " })");
    if (op === "read") return g.each("airtable.get({ " + base + ", " + table + ", id: " + g.p("id", "") + " })");
    return todo("Airtable (v1) " + op + " is not supported yet");
  },

  [B + "notion"]: (g) => {
    const p = g.params;
    const res = p.resource ?? "page";
    const op = p.operation ?? "create";
    g.env("NOTION_TOKEN", "Notion internal integration token (secret_...)");
    g.imp("notion");
    const simple = p.simple === false ? ", simple: false" : "";
    const props = notionProperties(g);
    if (res === "databasePage" && op === "create") {
      const parts = ["databaseId: " + g.v(p.databaseId ?? "")];
      if (p.title !== undefined && p.title !== "") parts.push("title: " + g.p("title", ""));
      if (props !== "{}") parts.push("properties: " + props);
      if (p.simple === false) parts.push("simple: false");
      return g.each("notion.createDatabasePage({ " + parts.join(", ") + " })");
    }
    if (res === "databasePage" && op === "update") {
      const parts = ["pageId: " + g.v(p.pageId ?? "")];
      if (p.title !== undefined && p.title !== "") parts.push("title: " + g.p("title", ""));
      if (props !== "{}") parts.push("properties: " + props);
      if (p.simple === false) parts.push("simple: false");
      return g.each("notion.updateDatabasePage({ " + parts.join(", ") + " })");
    }
    if (res === "databasePage" && op === "get") return g.each("notion.getPage({ pageId: " + g.v(p.pageId ?? "") + simple + " })");
    if (res === "page" && op === "create") {
      const parts = ["pageId: " + g.v(p.pageId ?? ""), "title: " + g.p("title", "")];
      if (p.simple === false) parts.push("simple: false");
      return g.each("notion.createPage({ " + parts.join(", ") + " })");
    }
    if (res === "page" && op === "get") return g.each("notion.getPage({ pageId: " + g.v(p.pageId ?? "") + simple + " })");
    return todo("Notion " + res + "/" + op + " is not supported yet");
  },
};

/** Compile n8n Notion propertiesUi.propertyValues into Notion API property objects. */
function notionProperties(g: NodeGen): string {
  const list: any[] = g.params.propertiesUi?.propertyValues ?? [];
  if (!Array.isArray(list) || !list.length) return "{}";
  const entries: string[] = [];
  for (const pv of list) {
    if (!pv || typeof pv.key !== "string") continue;
    const i = pv.key.lastIndexOf("|");
    const name = i === -1 ? pv.key : pv.key.slice(0, i);
    const type = i === -1 ? "" : pv.key.slice(i + 1);
    const rich = (v: string) => "[{ text: { content: " + v + " } }]";
    let val: string | undefined;
    switch (type) {
      case "title":
        val = "{ title: " + rich(g.v(pv.title ?? "")) + " }";
        break;
      case "rich_text":
        if (pv.richText === false || pv.textContent !== undefined) val = "{ rich_text: " + rich(g.v(pv.textContent ?? "")) + " }";
        else {
          g.warn("Notion rich_text with formatted blocks is not supported yet (use plain text)");
          continue;
        }
        break;
      case "email":
        val = "{ email: " + g.v(pv.emailValue ?? "") + " }";
        break;
      case "url":
        val = "{ url: " + g.v(pv.urlValue ?? "") + " }";
        break;
      case "phone_number":
        val = "{ phone_number: " + g.v(pv.phoneValue ?? "") + " }";
        break;
      case "number":
        val = "{ number: " + g.v(pv.numberValue ?? 0) + " }";
        break;
      case "checkbox":
        val = "{ checkbox: " + g.v(pv.checkboxValue ?? false) + " }";
        break;
      case "select":
        val = pv.selectValue === "" || pv.selectValue == null ? "{ select: null }" : "{ select: { name: " + g.v(pv.selectValue) + " } }";
        break;
      case "status":
        val = "{ status: { name: " + g.v(pv.statusValue ?? "") + " } }";
        break;
      case "multi_select": {
        const ms = pv.multiSelectValue;
        if (Array.isArray(ms)) val = "{ multi_select: [" + ms.map((x: unknown) => "{ name: " + g.v(x) + " }").join(", ") + "] }";
        else if (typeof ms === "string" && !ms.includes("{{") && !ms.startsWith("=")) {
          val = "{ multi_select: [" + ms.split(",").map((x: string) => x.trim()).filter(Boolean).map((x: string) => "{ name: " + JSON.stringify(x) + " }").join(", ") + "] }";
        } else {
          g.warn("Notion multi_select expressions are not supported yet");
          continue;
        }
        break;
      }
      case "date":
        val = "{ date: { start: " + g.v(pv.date ?? pv.dateStart ?? "") + " } }";
        break;
      default:
        g.warn("Notion property type \"" + type + "\" is not supported yet");
        continue;
    }
    entries.push(key(name) + ": " + val);
  }
  return entries.length ? "{ " + entries.join(", ") + " }" : "{}";
}

function openaiEnv(g: NodeGen) {
  g.env("OPENAI_API_KEY", "OpenAI API key");
  g.ctx.addEnv({ name: "OPENAI_BASE_URL", description: "Optional: OpenAI-compatible base URL (OpenRouter, Groq, Ollama...)", required: false });
}
function googleEnv(g: NodeGen) {
  g.env("GOOGLE_CLIENT_ID", "Google OAuth client ID (Gmail / Sheets)", true, false);
  g.env("GOOGLE_CLIENT_SECRET", "Google OAuth client secret");
  g.env("GOOGLE_REFRESH_TOKEN", "Google OAuth refresh token with gmail.send / spreadsheets scopes");
}

function llmNode(g: NodeGen, shape: "text" | "output"): string | Todo {
  const p = g.params;
  const subs = g.ctx.subNodes(g.node.name);
  const model = subs.find((s) => /lm(Chat)?OpenAi$/i.test(s.type));
  for (const s of subs) g.ctx.inlined.add(s.name);
  if (!model) {
    const other = subs.find((s) => (s as any).__conn === "ai_languageModel");
    return todo("needs an OpenAI chat model sub-node" + (other ? " (" + shortType(other.type) + " is not supported yet)" : ""));
  }
  const extra = subs.filter((s) => s !== model);
  if (extra.length) g.warn("sub-nodes " + extra.map((s) => s.name).join(", ") + " (tools/memory/parsers) are ignored - runs as a single LLM call");
  openaiEnv(g);
  g.imp("openai");
  const mp: any = model.parameters ?? {};
  const modelName = mp.model !== undefined ? g.v(mp.model) : "\"gpt-4o-mini\"";
  let prompt: string;
  if ((p.promptType ?? (g.version >= 1.5 || shape === "output" ? "auto" : "define")) === "define" || (p.text !== undefined && p.promptType !== "auto")) prompt = g.p("text", "");
  else { g.use("$json"); prompt = "$json.chatInput"; }
  const sys: string[] = [];
  if (shape === "output" && p.options?.systemMessage) sys.push(g.v(p.options.systemMessage));
  for (const m of p.messages?.messageValues ?? []) if (!m.type || m.type === "SystemMessagePromptTemplate") sys.push(g.v(m.message ?? ""));
  const msgs = [...sys.map((s) => "{ role: \"system\", content: " + s + " }"), "{ role: \"user\", content: " + prompt + " }"];
  const opts = ["model: " + modelName, "messages: [" + msgs.join(", ") + "]", "shape: " + JSON.stringify(shape)];
  if (mp.options?.temperature !== undefined) opts.push("temperature: " + g.v(mp.options.temperature));
  return g.each("openai.chat({ " + opts.join(", ") + " })");
}

/* ---------- main ---------- */

export function compile(wf: N8nWorkflow): CompileResult {
  const hoisted = detectConfigNodes(wf);
  const hoistedNames = new Set(hoisted.map((h) => h.node));
  const ctx = new Ctx(wf, configRewriter([...hoistedNames]));
  const nodes = wf.nodes.filter((n) => n.type !== B + "stickyNote");
  const triggers: TriggerInfo[] = [];
  const reports = new Map<string, NodeReport>();
  const bodies = new Map<string, string>();
  const meta = new Map<string, string[]>();

  // LLM parents first so their sub-nodes are known to be inlined
  const order = [...nodes].sort((a, b) => Number(/chainLlm|agent$/.test(b.type)) - Number(/chainLlm|agent$/.test(a.type)));
  for (const n of order) {
    const g = new NodeGen(n, ctx);
    const t = shortType(n.type);
    const extras: string[] = [];
    if (n.disabled) extras.push("disabled: true");
    if (n.continueOnFail || (n.onError && n.onError !== "stopWorkflow")) extras.push("onError: \"continue\"");
    if (n.alwaysOutputData) extras.push("alwaysOutputData: true");
    const tr = triggerInfo(n, wf);
    if (tr) {
      triggers.push(tr);
      if (tr.kind === "telegram") g.env("TELEGRAM_BOT_TOKEN", "Telegram bot token from @BotFather");
      bodies.set(n.name, "(ctx) => [ctx.input]");
      reports.set(n.name, { name: n.name, type: t, status: "trigger", note: tr.kind === "webhook" || tr.kind === "telegram" || tr.kind === "form" ? tr.method + " /webhook/" + tr.path : tr.kind === "schedule" ? tr.crons!.join(" | ") : "run from the UI or POST /api/run" });
      meta.set(n.name, extras);
      continue;
    }
    if (isTriggerType(n.type)) {
      triggers.push({ node: n.name, kind: "manual" });
      bodies.set(n.name, "(ctx) => [ctx.input]");
      reports.set(n.name, { name: n.name, type: t, status: "todo", note: "trigger not supported - runs on demand from the UI / API instead" });
      ctx.warnings.push(n.name + ": trigger " + t + " is not supported; use the UI or POST /api/run");
      meta.set(n.name, [...extras, "todo: " + JSON.stringify("trigger " + t + " is not supported")]);
      continue;
    }
    if (hoistedNames.has(n.name)) {
      const h = hoisted.find((x) => x.node === n.name)!;
      ctx.imports.add("setFields");
      ctx.imports.add("pick");
      bodies.set(n.name, "(ctx) => ctx.each(async ({ " + (h.keepInput ? "$json, " : "") + "$config }) => setFields(" + (h.keepInput ? "$json" : "{}") + ", pick($config, " + JSON.stringify(h.vars.map((v) => v.key)) + ")))");
      reports.set(n.name, { name: n.name, type: t, status: "hoisted", note: h.vars.length + " variable(s) -> n8n2app.config.json" + (h.vars.some((v) => v.secret) ? " + .env" : "") });
      meta.set(n.name, extras);
      continue;
    }
    if (ctx.inlined.has(n.name)) continue;
    const conv = C[n.type];
    let body: string | Todo;
    try {
      body = conv ? conv(g) : todo("\"" + n.type + "\" is not supported yet");
    } catch (e) {
      body = todo("conversion failed: " + (e as Error).message);
    }
    if (typeof body !== "string") {
      ctx.warnings.push(n.name + ": " + body.reason);
      bodies.set(n.name, "(ctx) => ctx.todo(" + JSON.stringify(body.reason) + ")");
      reports.set(n.name, { name: n.name, type: t, status: "todo", note: body.reason });
      meta.set(n.name, [...extras, "todo: " + JSON.stringify(body.reason)]);
    } else {
      bodies.set(n.name, body);
      reports.set(n.name, { name: n.name, type: t, status: "converted", note: g.notes.join("; ") || undefined });
      meta.set(n.name, extras);
    }
  }
  for (const name of ctx.inlined) {
    const n = nodes.find((x) => x.name === name)!;
    reports.set(name, { name, type: shortType(n.type), status: "inlined", note: "used by its parent AI node" });
  }

  // connections (main only)
  const conns: Record<string, { node: string; index: number }[][]> = {};
  for (const [from, outs] of Object.entries(wf.connections ?? {})) {
    if (!bodies.has(from)) continue;
    const main = (outs.main ?? []).map((l) => (l ?? []).filter((t) => bodies.has(t.node)).map((t) => ({ node: t.node, index: t.index ?? 0 })));
    if (main.some((l) => l.length)) conns[from] = main;
  }

  // execution order: BFS from triggers, then the rest
  const ordered: string[] = [];
  const seen = new Set<string>();
  const queue = triggers.map((t) => t.node);
  while (queue.length) {
    const n = queue.shift()!;
    if (seen.has(n) || !bodies.has(n)) continue;
    seen.add(n);
    ordered.push(n);
    for (const l of conns[n] ?? []) for (const t of l) queue.push(t.node);
  }
  for (const n of nodes) if (bodies.has(n.name) && !seen.has(n.name)) ordered.push(n.name);

  if (!triggers.length) {
    ctx.warnings.push("no trigger node found - the first node runs when you press Run");
    const first = ordered[0];
    if (first) triggers.push({ node: first, kind: "manual" });
  }

  // $env / $vars references
  const allCode = nodes.flatMap((n) => [...collectExpressions(n.parameters ?? {}), String(n.parameters?.jsCode ?? n.parameters?.functionCode ?? "")]).join("\n");
  for (const m of allCode.matchAll(/\$env(?:\.([A-Za-z_]\w*)|\[['"]([^'"]+)['"]\])/g)) {
    ctx.addEnv({ name: m[1] ?? m[2], description: "referenced as $env in the workflow", required: true });
  }
  const variables: Record<string, unknown> = {};
  for (const m of allCode.matchAll(/\$vars(?:\.([A-Za-z_]\w*)|\[['"]([^'"]+)['"]\])/g)) variables[m[1] ?? m[2]] = "";
  for (const h of hoisted) for (const v of h.vars) {
    if (v.secret) {
      variables[v.key] = { $env: v.env, secret: true };
      ctx.addEnv({ name: v.env!, description: "hoisted from \"" + h.node + "\" -> " + v.key, required: true, secret: true });
    } else variables[v.key] = v.value;
  }

  const byName = new Map(nodes.map((n) => [n.name, n]));
  const nodeCode = ordered.map((name) => {
    const n = byName.get(name)!;
    const lines = ["type: " + JSON.stringify(shortType(n.type)) + ",", ...(meta.get(name) ?? []).map((x) => x + ","), "run: " + bodies.get(name) + ","];
    return "    " + JSON.stringify(name) + ": {\n" + lines.map((l) => "      " + l).join("\n") + "\n    },";
  });
  const connCode = Object.entries(conns).map(([from, outs]) =>
    "    " + JSON.stringify(from) + ": [" + outs.map((l) => "[" + l.map((t) => "{ node: " + JSON.stringify(t.node) + ", index: " + t.index + " }").join(", ") + "]").join(", ") + "],");

  const name = wf.name || "n8n workflow";
  const code = [
    "// @ts-nocheck",
    "// Generated by n8n2app from \"" + name.replace(/"/g, "'") + "\". This file is plain TypeScript - edit it freely.",
    "// Each n8n node is one step below. ctx.each() runs once per input item; whatever you return becomes the output item(s).",
    "import { " + [...ctx.imports].sort().join(", ") + " } from \"./runtime/index.js\";",
    "",
    "export default defineWorkflow({",
    "  name: " + JSON.stringify(name) + ",",
    "  triggers: " + JSON.stringify(triggers, null, 2).replace(/\n/g, "\n  ") + ",",
    "  nodes: {",
    ...nodeCode,
    "  },",
    "  connections: {",
    ...connCode,
    "  },",
    "});",
    "",
  ].join("\n");

  const reportList = nodes.map((n) => reports.get(n.name)!).filter(Boolean);
  const ok = reportList.filter((r) => r.status !== "todo").length;
  return {
    name,
    code,
    triggers,
    nodes: reportList,
    env: [...ctx.env.values()],
    hoisted,
    variables,
    warnings: ctx.warnings,
    coverage: reportList.length ? Math.round((ok / reportList.length) * 1000) / 10 : 100,
  };
}

export { titleCase };
