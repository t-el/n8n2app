/** Small helpers used by generated workflow steps. */

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** String conversion used inside "{{ }}" templates (objects become JSON, like n8n). */
export function $str(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") {
    const anyV = v as any;
    if (typeof anyV.toISO === "function") return anyV.toISO();
    if (v instanceof Date) return v.toISOString();
    return JSON.stringify(v);
  }
  return String(v);
}

/** Read an environment variable ("" when missing). */
export const env = (name: string): string => process.env[name] ?? "";

export function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error("Missing environment variable " + name + " - add it to your .env file");
  return v;
}

export function parseJson(v: unknown): any {
  if (typeof v !== "string") return v;
  const s = v.trim();
  if (!s) return {};
  try {
    return JSON.parse(s);
  } catch {
    throw new Error("Invalid JSON: " + s.slice(0, 120));
  }
}

export const toNumber = (v: unknown) => (typeof v === "number" ? v : v === "" || v == null ? 0 : Number(v));
export const toBool = (v: unknown) => (typeof v === "string" ? ["true", "1", "yes", "on"].includes(v.toLowerCase()) : Boolean(v));

export function clone<T>(v: T): T {
  try {
    return structuredClone(v);
  } catch {
    return JSON.parse(JSON.stringify(v ?? null));
  }
}

export function getPath(o: any, path: string): any {
  return String(path).split(".").reduce((a, k) => (a == null ? undefined : a[k]), o);
}

function setPath(o: any, parts: string[], v: unknown) {
  let cur = o;
  for (const p of parts.slice(0, -1)) {
    if (cur[p] == null || typeof cur[p] !== "object") cur[p] = {};
    cur = cur[p];
  }
  cur[parts[parts.length - 1]] = v;
}

/** Set / Edit Fields */
export function setFields(base: unknown, values: Record<string, unknown>, dot = true): Record<string, unknown> {
  const out: any = base && typeof base === "object" ? clone(base) : {};
  for (const [k, v] of Object.entries(values ?? {})) {
    if (dot && k.includes(".")) setPath(out, k.split("."), v);
    else out[k] = v;
  }
  return out;
}

export function pick(o: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) out[k] = o?.[k];
  return out;
}

/* ---------- IF / Switch / Filter conditions ---------- */

type Row = [unknown, string, unknown, string?];

const isEmpty = (v: unknown) =>
  v === null || v === undefined || v === "" ||
  (Array.isArray(v) && v.length === 0) ||
  (typeof v === "object" && !Array.isArray(v) && !(v instanceof Date) && typeof (v as any).toISO !== "function" && Object.keys(v as object).length === 0);

const ts = (v: unknown) => +new Date(v as any);

export function test(l: unknown, op: string, r: unknown, type = "string", ic = false): boolean {
  const s = (v: unknown) => {
    const x = $str(v);
    return ic ? x.toLowerCase() : x;
  };
  const n = (v: unknown) => Number(v);
  const date = type === "dateTime";
  switch (op) {
    case "exists": return l !== undefined && l !== null;
    case "notExists": return l === undefined || l === null;
    case "empty": case "isEmpty": return isEmpty(l);
    case "notEmpty": case "isNotEmpty": return !isEmpty(l);
    case "true": return l === true || l === "true";
    case "false": return l === false || l === "false";
    case "equals": case "equal":
      if (type === "number") return n(l) === n(r);
      if (type === "boolean") return toBool(l) === toBool(r);
      if (date) return ts(l) === ts(r);
      return s(l) === s(r);
    case "notEquals": case "notEqual": return !test(l, "equals", r, type, ic);
    case "gt": case "after": return date || op === "after" ? ts(l) > ts(r) : n(l) > n(r);
    case "lt": case "before": return date || op === "before" ? ts(l) < ts(r) : n(l) < n(r);
    case "gte": case "afterOrEquals": return date || op === "afterOrEquals" ? ts(l) >= ts(r) : n(l) >= n(r);
    case "lte": case "beforeOrEquals": return date || op === "beforeOrEquals" ? ts(l) <= ts(r) : n(l) <= n(r);
    case "contains": return Array.isArray(l) ? l.map(s).includes(s(r)) : s(l).includes(s(r));
    case "notContains": return !test(l, "contains", r, type, ic);
    case "startsWith": return s(l).startsWith(s(r));
    case "notStartsWith": return !s(l).startsWith(s(r));
    case "endsWith": return s(l).endsWith(s(r));
    case "notEndsWith": return !s(l).endsWith(s(r));
    case "regex": case "notRegex": {
      const m = /^\/(.*)\/([a-z]*)$/s.exec(String(r));
      const re = m ? new RegExp(m[1], m[2]) : new RegExp(String(r), ic ? "i" : "");
      const ok = re.test($str(l));
      return op === "regex" ? ok : !ok;
    }
    case "lengthEquals": return ((l as any)?.length ?? 0) === n(r);
    case "lengthNotEquals": return ((l as any)?.length ?? 0) !== n(r);
    case "lengthGt": return ((l as any)?.length ?? 0) > n(r);
    case "lengthLt": return ((l as any)?.length ?? 0) < n(r);
    case "lengthGte": return ((l as any)?.length ?? 0) >= n(r);
    case "lengthLte": return ((l as any)?.length ?? 0) <= n(r);
    default: throw new Error('Unsupported condition operator "' + op + '"');
  }
}

export function cond(combinator: string, rows: Row[], ignoreCase = false): boolean {
  if (!rows.length) return true;
  const res = rows.map(([l, op, r, type]) => test(l, op, r, type, ignoreCase));
  return combinator === "or" ? res.some(Boolean) : res.every(Boolean);
}

export function switchRoute(tests: [() => boolean, number][], fallback: number, all: boolean): number | number[] {
  const hits: number[] = [];
  for (const [t, out] of tests) {
    if (t()) {
      if (!all) return out;
      hits.push(out);
    }
  }
  return hits.length ? hits : fallback;
}

/* ---------- item helpers ---------- */

export interface ItemLike { json: any; binary?: any; pairedItem?: any }

export function merge(inputs: ItemLike[][], o: { mode: string; input?: number; empty?: boolean; fields?: [string, string][]; join?: string }): ItemLike[] {
  const a = inputs[0] ?? [];
  const b = inputs[1] ?? [];
  switch (o.mode) {
    case "choose": return o.empty ? [{ json: {} }] : inputs[o.input ?? 0] ?? [];
    case "position": {
      const n = Math.min(a.length, b.length);
      return Array.from({ length: n }, (_, i) => ({ json: { ...a[i].json, ...b[i].json } }));
    }
    case "all": return a.flatMap((x) => b.map((y) => ({ json: { ...x.json, ...y.json } })));
    case "fields": {
      const f = o.fields ?? [];
      const match = (x: ItemLike, y: ItemLike) => f.every(([k1, k2]) => $str(getPath(x.json, k1)) === $str(getPath(y.json, k2)));
      const join = o.join ?? "keepMatches";
      const out: ItemLike[] = [];
      const usedB = new Set<number>();
      for (const x of a) {
        const idx = b.findIndex((y) => match(x, y));
        if (idx >= 0) usedB.add(idx);
        if (join === "keepMatches" && idx >= 0) out.push({ json: { ...x.json, ...b[idx].json } });
        else if (join === "keepInput1" && idx >= 0) out.push(x);
        else if (join === "keepNonMatches" && idx < 0) out.push(x);
        else if (join === "keepEverything") out.push({ json: { ...x.json, ...(idx >= 0 ? b[idx].json : {}) } });
        else if (join === "enrichInput1") out.push({ json: { ...x.json, ...(idx >= 0 ? b[idx].json : {}) } });
      }
      if (join === "keepEverything" || join === "keepNonMatches") b.forEach((y, i) => !usedB.has(i) && out.push(y));
      if (join === "enrichInput2") for (const y of b) {
        const x = a.find((x) => match(x, y));
        out.push({ json: { ...(x?.json ?? {}), ...y.json } });
      }
      return out;
    }
    default: return inputs.flat();
  }
}

export function splitOut(items: ItemLike[], field: string, keepOthers: boolean, dest: string): ItemLike[] {
  const out: ItemLike[] = [];
  for (const it of items) {
    let v = getPath(it.json, field);
    if (v === undefined) continue;
    if (!Array.isArray(v)) v = typeof v === "object" && v ? Object.values(v) : [v];
    for (const el of v as unknown[]) {
      if (keepOthers) {
        const rest = { ...it.json };
        delete rest[field];
        out.push({ json: { ...rest, [dest || field]: el } });
      } else if (el && typeof el === "object" && !Array.isArray(el) && !dest) out.push({ json: el });
      else out.push({ json: { [dest || field]: el } });
    }
  }
  return out;
}

export function aggregate(items: ItemLike[], spec: { mode: string; dest?: string; fields?: { field: string; out: string }[] }): ItemLike[] {
  if (spec.mode === "all") return [{ json: { [spec.dest || "data"]: items.map((i) => i.json) } }];
  const json: Record<string, unknown[]> = {};
  for (const f of spec.fields ?? []) json[f.out] = items.map((i) => getPath(i.json, f.field)).filter((v) => v !== undefined);
  return [{ json }];
}

export function sortItems(items: ItemLike[], fields: { field: string; order: string }[]): ItemLike[] {
  return [...items].sort((x, y) => {
    for (const f of fields) {
      const a = getPath(x.json, f.field), b = getPath(y.json, f.field);
      if (a === b) continue;
      const c = a > b ? 1 : -1;
      return f.order === "descending" ? -c : c;
    }
    return 0;
  });
}
