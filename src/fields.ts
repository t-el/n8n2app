import type { N8nWorkflow } from "./schema.js";
import { collectExpressions, reEsc } from "./expressions.js";
import { titleCase } from "./util.js";

export interface FormField {
  name: string;
  in: "body" | "query";
  label: string;
  type: "text" | "number" | "email" | "textarea" | "checkbox" | "json" | "url" | "date";
  placeholder?: string;
  required?: boolean;
  default?: unknown;
}

export function guessType(name: string): FormField["type"] {
  const n = name.toLowerCase();
  if (/e-?mail/.test(n)) return "email";
  if (/(url|link|website)$/.test(n)) return "url";
  if (/(count|amount|age|score|qty|quantity|price|total|number|budget|limit|id)$/.test(n)) return "number";
  if (/(message|text|content|description|prompt|body|notes?|question|comment|details)$/.test(n)) return "textarea";
  if (/^(is|has)[A-Z_]|enabled$|active$/.test(name)) return "checkbox";
  if (/(date|day)$/.test(n)) return "date";
  return "text";
}

/** Infer webhook form fields by scanning every expression for $json.body.x / $('Webhook').item.json.body.x */
export function inferWebhookFields(wf: N8nWorkflow, webhookNode: string): FormField[] {
  const exprs = wf.nodes.flatMap((n) => collectExpressions(n.parameters ?? {}));
  for (const n of wf.nodes) if (typeof n.parameters?.jsCode === "string") exprs.push(n.parameters.jsCode);
  const wn = reEsc(webhookNode);
  const prefix =
    "(?:\\$json|\\$input\\.(?:item|first\\(\\))\\.json|\\$\\(['\"]" + wn + "['\"]\\)\\.(?:item|first\\(\\)|last\\(\\))\\.json|\\$node\\[['\"]" + wn + "['\"]\\]\\.json)";
  const re = new RegExp(prefix + "\\s*(?:\\.(body|query)|\\[['\"](body|query)['\"]\\])\\s*(?:\\.([A-Za-z_$][\\w$]*)|\\[['\"]([^'\"]+)['\"]\\])", "g");
  const found = new Map<string, FormField>();
  for (const e of exprs) {
    for (const m of e.matchAll(re)) {
      const where = (m[1] ?? m[2]) as "body" | "query";
      const name = m[3] ?? m[4];
      if (!name || found.has(name)) continue;
      const type = guessType(name);
      found.set(name, { name, in: where, label: titleCase(name), type, placeholder: guessPlaceholder(name, type) });
    }
  }
  return [...found.values()];
}

export function guessPlaceholder(name: string, type: FormField["type"]): string {
  const n = name.toLowerCase();
  if (type === "email") return "jane@company.com";
  if (type === "url") return "https://example.com";
  if (type === "number") return "42";
  if (type === "date") return "2025-01-31";
  if (/name$/.test(n)) return n.includes("company") ? "Acme Inc." : "Jane Doe";
  if (/company|org/.test(n)) return "Acme Inc.";
  if (/country/.test(n)) return "US";
  if (/phone/.test(n)) return "+1 555 0100";
  if (type === "textarea") return "Type here…";
  return "";
}
