import type { N8nNode, N8nWorkflow } from "./schema.js";
import { isExpression, splitTemplate } from "./expressions.js";
import { envName, words } from "./util.js";

export interface SetField {
  name: string;
  value: unknown;
  type?: string;
}

/** Normalised fields of a Set / Edit Fields node (all versions). null = raw JSON mode. */
export function setFields(node: N8nNode): SetField[] | null {
  const p = node.parameters ?? {};
  if (p.mode === "raw") return null;
  if (p.assignments?.assignments) {
    return (p.assignments.assignments as any[]).map((a) => ({ name: String(a.name ?? ""), value: a.value, type: a.type }));
  }
  if (p.fields?.values) {
    return (p.fields.values as any[]).map((f) => ({
      name: String(f.name ?? ""),
      type: f.type ?? "stringValue",
      value: f.stringValue ?? f.numberValue ?? f.booleanValue ?? f.arrayValue ?? f.objectValue ?? f.value ?? "",
    })).map((f) => ({ ...f, type: String(f.type).replace(/Value$/, "") }));
  }
  if (p.values && typeof p.values === "object") {
    const out: SetField[] = [];
    for (const [type, list] of Object.entries(p.values)) {
      for (const f of (list as any[]) ?? []) out.push({ name: String(f.name ?? ""), value: f.value ?? "", type });
    }
    return out;
  }
  return [];
}

/** Does a Set node keep the incoming fields? (differs per version) */
export function setKeepsInput(node: N8nNode): boolean {
  const p = node.parameters ?? {};
  const v = node.typeVersion ?? 1;
  if (typeof p.includeOtherFields === "boolean") return p.includeOtherFields;
  if (typeof p.include === "string") return p.include !== "none";
  if (v >= 3.3) return false;
  if (v >= 3) return true;
  return !p.keepOnlySet;
}

export const isStatic = (v: unknown) =>
  !isExpression(v) || !splitTemplate((v as string).slice(1)).some((x) => "code" in x);

export const staticValue = (v: unknown) => (isExpression(v) ? (v as string).slice(1) : v);

const SECRET_WORDS = new Set(["key", "apikey", "token", "secret", "password", "passwd", "pwd", "pass", "credential", "credentials"]);
export const isSecretName = (name: string) => {
  const ws = words(name);
  return ws.some((w) => SECRET_WORDS.has(w) || w.endsWith("token") || w.endsWith("secret") || w.endsWith("password") || w === "apikey") ||
    /api_?key/i.test(name);
};

export interface HoistedVar {
  key: string;
  value: unknown;
  secret: boolean;
  env?: string;
  type?: string;
}
export interface HoistedNode {
  node: string;
  keepInput: boolean;
  vars: HoistedVar[];
}

const CONFIG_NAME = /\b(config|configuration|settings|variables|vars|constants|env)\b/i;
const TRIGGER_RE = /(trigger|webhook|^n8n-nodes-base\.(start|cron))/i;

export function detectConfigNodes(wf: N8nWorkflow): HoistedNode[] {
  const parents = new Map<string, string[]>();
  for (const [from, outs] of Object.entries(wf.connections ?? {})) {
    for (const list of outs.main ?? []) for (const t of list ?? []) {
      parents.set(t.node, [...(parents.get(t.node) ?? []), from]);
    }
  }
  const byName = new Map(wf.nodes.map((n) => [n.name, n]));
  const out: HoistedNode[] = [];
  const usedKeys = new Set<string>();
  for (const n of wf.nodes) {
    if (n.type !== "n8n-nodes-base.set" || n.disabled) continue;
    const fields = setFields(n);
    if (!fields || fields.length === 0) continue;
    const named = CONFIG_NAME.test(n.name.replace(/[_-]/g, " "));
    const ps = parents.get(n.name) ?? [];
    const afterTrigger = ps.length > 0 && ps.every((p) => TRIGGER_RE.test(byName.get(p)?.type ?? ""));
    const allStatic = fields.every((f) => isStatic(f.value));
    if (!allStatic || !(named || afterTrigger)) continue;
    out.push({
      node: n.name,
      keepInput: setKeepsInput(n),
      vars: fields.filter((f) => f.name).map((f) => {
        const secret = isSecretName(f.name);
        let env: string | undefined;
        if (secret) {
          env = envName(f.name);
          while (usedKeys.has("env:" + env)) env += "_2";
          usedKeys.add("env:" + env);
        }
        let value = staticValue(f.value);
        if (f.type === "number" && typeof value === "string" && value.trim() !== "" && !isNaN(Number(value))) value = Number(value);
        if (f.type === "boolean" && typeof value === "string") value = value === "true";
        return { key: f.name, value, secret, env, type: f.type };
      }),
    });
  }
  return out;
}
