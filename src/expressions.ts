/** Compiles n8n expressions ("={{ $json.x }}") into plain TypeScript. */

export const SCOPE_VARS = [
  "$json", "$input", "$node", "$", "$now", "$today", "$env", "$vars", "$config", "$execution",
  "$workflow", "$itemIndex", "$runIndex", "$binary", "$items", "$prevNode", "DateTime",
] as const;

export type Part = { text: string } | { code: string };

export const isExpression = (v: unknown): v is string => typeof v === "string" && v.startsWith("=");

export function splitTemplate(s: string): Part[] {
  const parts: Part[] = [];
  let i = 0;
  while (i < s.length) {
    const start = s.indexOf("{{", i);
    if (start < 0) {
      parts.push({ text: s.slice(i) });
      break;
    }
    if (start > i) parts.push({ text: s.slice(i, start) });
    let j = start + 2;
    let depth = 0;
    let q: string | null = null;
    let end = -1;
    for (; j < s.length; j++) {
      const c = s[j];
      if (q) {
        if (c === "\\") j++;
        else if (c === q) q = null;
        continue;
      }
      if (c === '"' || c === "'" || c === "\x60") q = c;
      else if (c === "{") depth++;
      else if (c === "}") {
        if (depth === 0 && s[j + 1] === "}") {
          end = j;
          break;
        }
        depth--;
      }
    }
    if (end < 0) {
      parts.push({ text: s.slice(start) });
      break;
    }
    parts.push({ code: s.slice(start + 2, end).trim() });
    i = end + 2;
  }
  return parts.filter((p) => !("text" in p) || p.text.length > 0);
}

const BT = "\x60";
export const escapeTemplateText = (t: string) =>
  t.replace(/\\/g, "\\\\").split(BT).join("\\" + BT).split("$" + "{").join("\\$" + "{");

/** Which scope variables an expression's code reads. */
export function scanUses(code: string, into = new Set<string>()): Set<string> {
  const re = /(?<![\w$.])(\$[A-Za-z_]\w*|\$(?=\s*\()|DateTime)/g;
  for (const m of code.matchAll(re)) if ((SCOPE_VARS as readonly string[]).includes(m[1])) into.add(m[1]);
  return into;
}

export interface Compiled {
  code: string;
  uses: Set<string>;
  dynamic: boolean;
}

/**
 * Compile a parameter string. Returns a TS expression.
 * - "={{ $json.x }}"         -> ($json.x)           (raw value, like n8n)
 * - "=Hi {{ $json.name }}!"  -> template literal using $str()
 * - "plain"                  -> "plain"
 */
export function compileValue(raw: string, rewrite: (code: string) => string = (c) => c): Compiled {
  if (!isExpression(raw)) return { code: JSON.stringify(raw), uses: new Set(), dynamic: false };
  const parts = splitTemplate(raw.slice(1));
  const uses = new Set<string>();
  const codes = parts.filter((p): p is { code: string } => "code" in p);
  if (codes.length === 0) return { code: JSON.stringify(raw.slice(1)), uses, dynamic: false };
  for (const c of codes) c.code = rewrite(c.code);
  for (const c of codes) scanUses(c.code, uses);
  if (parts.length === 1) return { code: "(" + codes[0].code + ")", uses, dynamic: true };
  const body = parts
    .map((p) => ("text" in p ? escapeTemplateText(p.text) : "$" + "{$str(" + p.code + ")}"))
    .join("");
  return { code: BT + body + BT, uses, dynamic: true };
}

/** All expression strings inside a parameter tree. */
export function collectExpressions(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") {
    if (isExpression(v)) out.push(v);
  } else if (Array.isArray(v)) v.forEach((x) => collectExpressions(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => collectExpressions(x, out));
  return out;
}

export const reEsc = (s: string) => s.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&");

/** Rewrites references to hoisted Config nodes so they read from the runtime config. */
export function configRewriter(nodeNames: string[]): (code: string) => string {
  if (!nodeNames.length) return (c) => c;
  const alt = nodeNames.map(reEsc).join("|");
  const q = "['\"\x60]";
  const a = new RegExp("\\$\\(\\s*" + q + "(?:" + alt + ")" + q + "\\s*\\)\\s*\\.\\s*(?:item|first\\(\\s*\\)|last\\(\\s*\\)|all\\(\\s*\\)\\s*\\[\\s*0\\s*\\]|itemMatching\\([^)]*\\))\\s*\\.\\s*json", "g");
  const b = new RegExp("\\$node\\s*\\[\\s*" + q + "(?:" + alt + ")" + q + "\\s*\\]\\s*\\.\\s*json", "g");
  const c = new RegExp("\\$items\\(\\s*" + q + "(?:" + alt + ")" + q + "\\s*\\)\\s*\\[\\s*0\\s*\\]\\s*\\.\\s*json", "g");
  return (code) => code.replace(a, "$config").replace(b, "$config").replace(c, "$config");
}
