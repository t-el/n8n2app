/** REST implementations of popular n8n app nodes. Every base URL can be overridden with an env var. */
import { Buffer } from "node:buffer";
import { env, requireEnv } from "./helpers.js";

export interface HttpOptions {
  method?: string;
  url: string;
  query?: Record<string, unknown>;
  headers?: Record<string, unknown>;
  body?: unknown;
  bodyType?: "json" | "form" | "multipart" | "raw";
  contentType?: string;
  responseFormat?: "json" | "text";
  fullResponse?: boolean;
  timeout?: number;
  auth?:
    | { type: "header"; name: string; value: string }
    | { type: "bearer"; token: string }
    | { type: "basic"; user: string; password: string }
    | { type: "query"; name: string; value: string };
}

const str = (v: unknown) => (typeof v === "object" && v !== null ? JSON.stringify(v) : String(v));

export async function http(o: HttpOptions): Promise<any> {
  if (!o.url) throw new Error("HTTP Request: URL is empty");
  const url = new URL(String(o.url));
  for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined && v !== null) url.searchParams.append(k, str(v));
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.headers ?? {})) if (v !== undefined && v !== null) headers[k] = str(v);
  const a = o.auth;
  if (a?.type === "header") headers[a.name || "Authorization"] = a.value;
  if (a?.type === "bearer") headers["Authorization"] = "Bearer " + a.token;
  if (a?.type === "basic") headers["Authorization"] = "Basic " + Buffer.from(a.user + ":" + a.password).toString("base64");
  if (a?.type === "query") url.searchParams.set(a.name, a.value);
  const hasCT = () => Object.keys(headers).some((k) => k.toLowerCase() === "content-type");
  const method = String(o.method ?? "GET").toUpperCase();
  let body: any;
  if (o.body !== undefined && !["GET", "HEAD"].includes(method)) {
    switch (o.bodyType ?? "json") {
      case "form":
        body = new URLSearchParams(Object.entries((o.body ?? {}) as object).map(([k, v]) => [k, str(v)]));
        break;
      case "multipart": {
        const fd = new FormData();
        for (const [k, v] of Object.entries((o.body ?? {}) as object)) fd.append(k, str(v));
        body = fd;
        break;
      }
      case "raw":
        body = str(o.body);
        if (!hasCT()) headers["Content-Type"] = o.contentType ?? "text/plain";
        break;
      default:
        body = typeof o.body === "string" ? o.body : JSON.stringify(o.body);
        if (!hasCT()) headers["Content-Type"] = "application/json";
    }
  }
  const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(o.timeout ?? 300_000) });
  const text = await res.text();
  let data: any = text;
  if (o.responseFormat !== "text") {
    const ct = res.headers.get("content-type") ?? "";
    if (o.responseFormat === "json" || ct.includes("json") || /^\s*[[{]/.test(text)) {
      try {
        data = JSON.parse(text);
      } catch {
        if (o.responseFormat === "json") throw new Error("Response from " + url.host + " is not JSON");
      }
    }
  }
  if (!res.ok) throw new Error("HTTP " + res.status + " " + res.statusText + " from " + url.host + ": " + text.slice(0, 300));
  if (o.fullResponse) return { statusCode: res.status, headers: Object.fromEntries(res.headers), body: data };
  if (typeof data === "string") return { data };
  return data;
}

/* ---------- OpenAI (or any OpenAI-compatible API) ---------- */

export const openai = {
  async chat(o: { model?: string; messages: { role: string; content: unknown }[]; system?: string; json?: boolean; temperature?: number; maxTokens?: number; simplify?: boolean; shape?: "message" | "text" | "output" }) {
    const base = (env("OPENAI_BASE_URL") || "https://api.openai.com/v1").replace(/\/$/, "");
    const messages = [...(o.system ? [{ role: "system", content: o.system }] : []), ...o.messages].map((m) => ({ role: m.role, content: typeof m.content === "string" ? m.content : str(m.content) }));
    const r = await http({
      method: "POST", url: base + "/chat/completions",
      body: { model: o.model || "gpt-4o-mini", messages, temperature: o.temperature, max_tokens: o.maxTokens, response_format: o.json ? { type: "json_object" } : undefined },
      auth: { type: "bearer", token: requireEnv("OPENAI_API_KEY") },
    });
    const choice = r.choices?.[0] ?? {};
    let content: any = choice.message?.content ?? "";
    if (o.json) try { content = JSON.parse(content); } catch { /* keep text */ }
    if (o.shape === "text") return { text: content };
    if (o.shape === "output") return { output: content };
    if (o.simplify === false) return r;
    return { index: choice.index ?? 0, message: { role: "assistant", content }, finish_reason: choice.finish_reason };
  },
  async image(o: { model?: string; prompt: string }) {
    const base = (env("OPENAI_BASE_URL") || "https://api.openai.com/v1").replace(/\/$/, "");
    const r = await http({ method: "POST", url: base + "/images/generations", body: { model: o.model || "dall-e-3", prompt: o.prompt, n: 1, size: "1024x1024" }, auth: { type: "bearer", token: requireEnv("OPENAI_API_KEY") } });
    return r.data?.[0] ?? r;
  },
};

/* ---------- Slack ---------- */

export const slack = {
  async postMessage(o: { channel: unknown; text?: unknown; blocks?: unknown; thread_ts?: unknown }) {
    const base = env("SLACK_API_URL") || "https://slack.com/api";
    const r = await http({ method: "POST", url: base + "/chat.postMessage", body: { channel: String(o.channel ?? ""), text: o.text == null ? "" : str(o.text), blocks: o.blocks, thread_ts: o.thread_ts }, auth: { type: "bearer", token: requireEnv("SLACK_BOT_TOKEN") } });
    if (r.ok === false) throw new Error("Slack error: " + r.error);
    return r;
  },
};

/* ---------- Google (Gmail + Sheets) ---------- */

let gToken: { token: string; exp: number } | undefined;
export async function googleToken(): Promise<string> {
  if (env("GOOGLE_ACCESS_TOKEN")) return env("GOOGLE_ACCESS_TOKEN");
  if (gToken && gToken.exp > Date.now() + 60_000) return gToken.token;
  const res = await fetch(env("GOOGLE_TOKEN_URL") || "https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: requireEnv("GOOGLE_CLIENT_ID"), client_secret: requireEnv("GOOGLE_CLIENT_SECRET"), refresh_token: requireEnv("GOOGLE_REFRESH_TOKEN"), grant_type: "refresh_token" }),
  });
  const j: any = await res.json();
  if (!res.ok) throw new Error("Google OAuth error: " + (j.error_description ?? j.error ?? res.status));
  gToken = { token: j.access_token, exp: Date.now() + (j.expires_in ?? 3600) * 1000 };
  return gToken.token;
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

export const gmail = {
  async send(o: { to: unknown; subject?: unknown; body?: unknown; html?: boolean; cc?: unknown; bcc?: unknown; fromName?: unknown; replyTo?: unknown }) {
    const lines = ["To: " + str(o.to)];
    if (o.cc) lines.push("Cc: " + str(o.cc));
    if (o.bcc) lines.push("Bcc: " + str(o.bcc));
    if (o.replyTo) lines.push("Reply-To: " + str(o.replyTo));
    if (o.fromName) lines.push("From: =?UTF-8?B?" + b64(str(o.fromName)) + "?= <me>");
    lines.push("Subject: =?UTF-8?B?" + b64(str(o.subject ?? "")) + "?=", "MIME-Version: 1.0", "Content-Type: " + (o.html ? "text/html" : "text/plain") + "; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64(str(o.body ?? "")));
    const raw = Buffer.from(lines.join("\r\n")).toString("base64url");
    const base = env("GMAIL_API_URL") || "https://gmail.googleapis.com/gmail/v1";
    return http({ method: "POST", url: base + "/users/me/messages/send", body: { raw }, auth: { type: "bearer", token: await googleToken() } });
  },
};

type SheetRef = { mode?: string; value: unknown; name?: string | null };
const docId = (v: unknown) => {
  const s = String(v ?? "");
  return /\/d\/([a-zA-Z0-9-_]+)/.exec(s)?.[1] ?? s;
};
async function gsheets(method: string, path: string, body?: unknown) {
  const base = env("GOOGLE_SHEETS_API_URL") || "https://sheets.googleapis.com/v4/spreadsheets";
  return http({ method, url: base + "/" + path, body, auth: { type: "bearer", token: await googleToken() } });
}
async function sheetTitle(id: string, s: SheetRef): Promise<string> {
  if (s.name) return s.name;
  if (s.mode === "name" || (typeof s.value === "string" && !/^(gid=)?\d+$/.test(s.value))) return String(s.value);
  const gid = Number(String(s.value ?? 0).replace(/^gid=/, ""));
  const meta = await gsheets("GET", id + "?fields=sheets.properties");
  const sh = meta.sheets?.find((x: any) => x.properties.sheetId === gid) ?? meta.sheets?.[0];
  return sh?.properties?.title ?? "Sheet1";
}
const rng = (title: string, a1 = "") => encodeURIComponent("'" + title.replace(/'/g, "''") + "'" + (a1 ? "!" + a1 : ""));

export const sheets = {
  async read(o: { spreadsheet: unknown; sheet: SheetRef }) {
    const id = docId(o.spreadsheet);
    const title = await sheetTitle(id, o.sheet);
    const r = await gsheets("GET", id + "/values/" + rng(title));
    const [head = [], ...rows] = (r.values ?? []) as string[][];
    return rows.map((row, i) => ({ row_number: i + 2, ...Object.fromEntries(head.map((h, j) => [h, row[j] ?? ""])) }));
  },
  async append(o: { spreadsheet: unknown; sheet: SheetRef; row: Record<string, unknown> }) {
    const id = docId(o.spreadsheet);
    const title = await sheetTitle(id, o.sheet);
    const h = await gsheets("GET", id + "/values/" + rng(title, "1:1"));
    let head: string[] = h.values?.[0] ?? [];
    const row = o.row ?? {};
    if (!head.length) {
      head = Object.keys(row);
      await gsheets("PUT", id + "/values/" + rng(title, "A1") + "?valueInputOption=USER_ENTERED", { values: [head] });
    }
    const values = head.map((k) => (row[k] === undefined ? "" : str(row[k])));
    await gsheets("POST", id + "/values/" + rng(title, "A1") + ":append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS", { values: [values] });
    return row;
  },
  async upsert(o: { spreadsheet: unknown; sheet: SheetRef; row: Record<string, unknown>; matchOn: string[]; insert: boolean }) {
    const rows = await sheets.read(o);
    const keys = o.matchOn.length ? o.matchOn : Object.keys(o.row).slice(0, 1);
    const hit = rows.find((r: any) => keys.every((k) => String(r[k]) === String(o.row[k])));
    if (!hit) return o.insert ? sheets.append(o) : { ...o.row, updated: false };
    const id = docId(o.spreadsheet);
    const title = await sheetTitle(id, o.sheet);
    const h = await gsheets("GET", id + "/values/" + rng(title, "1:1"));
    const head: string[] = h.values?.[0] ?? [];
    const merged: any = { ...hit, ...o.row };
    await gsheets("PUT", id + "/values/" + rng(title, "A" + hit.row_number) + "?valueInputOption=USER_ENTERED", { values: [head.map((k) => (merged[k] === undefined ? "" : str(merged[k])))] });
    return merged;
  },
  async clear(o: { spreadsheet: unknown; sheet: SheetRef }) {
    const id = docId(o.spreadsheet);
    const title = await sheetTitle(id, o.sheet);
    return gsheets("POST", id + "/values/" + rng(title) + ":clear", {});
  },
};

/* ---------- Telegram ---------- */

export const telegram = {
  async call(method: string, params: Record<string, unknown>) {
    const base = env("TELEGRAM_API_BASE") || "https://api.telegram.org";
    const body: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "" && k !== "appendAttribution") body[k] = v;
    const r = await http({ method: "POST", url: base + "/bot" + requireEnv("TELEGRAM_BOT_TOKEN") + "/" + method, body });
    if (r.ok === false) throw new Error("Telegram error: " + r.description);
    return r;
  },
};

/* ---------- Airtable ---------- */

const at = (base: unknown, table: unknown) => {
  const b = /(app[a-zA-Z0-9]+)/.exec(String(base ?? ""))?.[1] ?? String(base ?? "");
  const t = /(tbl[a-zA-Z0-9]+)/.exec(String(table ?? ""))?.[1] ?? String(table ?? "");
  return (env("AIRTABLE_API_URL") || "https://api.airtable.com/v0") + "/" + b + "/" + encodeURIComponent(t);
};
const atAuth = () => ({ type: "bearer" as const, token: requireEnv("AIRTABLE_TOKEN") });
const flat = (r: any) => ({ id: r.id, createdTime: r.createdTime, ...r.fields });

export const airtable = {
  async create(o: { base: unknown; table: unknown; fields: Record<string, unknown>; typecast?: boolean }) {
    const r = await http({ method: "POST", url: at(o.base, o.table), body: { fields: o.fields, typecast: o.typecast }, auth: atAuth() });
    return { id: r.id, createdTime: r.createdTime, fields: r.fields };
  },
  async search(o: { base: unknown; table: unknown; filterByFormula?: unknown; limit?: number }) {
    const out: any[] = [];
    let offset: string | undefined;
    do {
      const r = await http({ url: at(o.base, o.table), query: { filterByFormula: o.filterByFormula || undefined, offset, pageSize: 100 }, auth: atAuth() });
      out.push(...(r.records ?? []).map(flat));
      offset = r.offset;
    } while (offset && (!o.limit || out.length < o.limit));
    return o.limit ? out.slice(0, o.limit) : out;
  },
  async get(o: { base: unknown; table: unknown; id: unknown }) {
    return flat(await http({ url: at(o.base, o.table) + "/" + String(o.id), auth: atAuth() }));
  },
  async remove(o: { base: unknown; table: unknown; id: unknown }) {
    return http({ method: "DELETE", url: at(o.base, o.table) + "/" + String(o.id), auth: atAuth() });
  },
  async update(o: { base: unknown; table: unknown; fields: Record<string, any>; matchOn: string[]; upsert: boolean; typecast?: boolean }) {
    const { id, ...fields } = o.fields ?? {};
    if (!o.upsert && (o.matchOn.length === 0 || o.matchOn[0] === "id")) {
      const r = await http({ method: "PATCH", url: at(o.base, o.table) + "/" + String(id), body: { fields, typecast: o.typecast }, auth: atAuth() });
      return flat(r);
    }
    const r = await http({ method: "PATCH", url: at(o.base, o.table), body: { performUpsert: { fieldsToMergeOn: o.matchOn }, records: [{ fields }], typecast: o.typecast }, auth: atAuth() });
    return (r.records ?? []).map(flat);
  },
};

/* ---------- Notion ---------- */

const notionVersion = () => env("NOTION_VERSION") || "2022-06-28";
const notionBase = () => (env("NOTION_API_URL") || "https://api.notion.com/v1").replace(/\/$/, "");
const notionAuth = () => ({ type: "bearer" as const, token: requireEnv("NOTION_TOKEN") });
const notionId = (v: unknown) => {
  const s = String(v ?? "").trim();
  const hex = /([a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/i.exec(s)?.[1];
  if (!hex) return s;
  const bare = hex.replace(/-/g, "");
  return bare.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
};
async function notionHttp(method: string, path: string, body?: unknown) {
  return http({ method, url: notionBase() + path, body, auth: notionAuth(), headers: { "Notion-Version": notionVersion() } });
}
const rich = (content: unknown) => [{ text: { content: content == null ? "" : str(content) } }];
function simplifyPage(page: any) {
  if (!page || page.object !== "page") return page;
  const flat: Record<string, unknown> = {};
  let name = "";
  for (const [k, p] of Object.entries(page.properties ?? {}) as [string, any][]) {
    const t = p?.type;
    if (t === "title") {
      name = (p.title ?? []).map((x: any) => x.plain_text ?? x.text?.content ?? "").join("");
      flat[k] = name;
    } else if (t === "rich_text") flat[k] = (p.rich_text ?? []).map((x: any) => x.plain_text ?? x.text?.content ?? "").join("");
    else if (t === "select" || t === "status") flat[k] = p[t]?.name ?? null;
    else if (t === "multi_select") flat[k] = (p.multi_select ?? []).map((x: any) => x.name);
    else if (["email", "url", "phone_number", "number", "checkbox", "created_time", "last_edited_time"].includes(t)) flat[k] = p[t];
    else if (t === "date") flat[k] = p.date;
    else flat[k] = p?.[t];
  }
  return { id: page.id, url: page.url, name, ...flat };
}
async function titleKey(databaseId: string): Promise<string> {
  const db = await notionHttp("GET", "/databases/" + databaseId);
  return Object.keys(db.properties ?? {}).find((k) => db.properties[k]?.type === "title") ?? "Name";
}

export const notion = {
  async createDatabasePage(o: { databaseId: unknown; title?: unknown; properties?: Record<string, unknown>; simple?: boolean }) {
    const databaseId = notionId(o.databaseId);
    const properties: Record<string, unknown> = { ...(o.properties ?? {}) };
    const hasTitle = Object.values(properties).some((p: any) => p && typeof p === "object" && "title" in p);
    if (!hasTitle && o.title != null && o.title !== "") properties[await titleKey(databaseId)] = { title: rich(o.title) };
    const page = await notionHttp("POST", "/pages", { parent: { database_id: databaseId }, properties });
    return o.simple === false ? page : simplifyPage(page);
  },
  async updateDatabasePage(o: { pageId: unknown; title?: unknown; properties?: Record<string, unknown>; simple?: boolean }) {
    const pageId = notionId(o.pageId);
    const properties: Record<string, unknown> = { ...(o.properties ?? {}) };
    if (o.title != null && o.title !== "" && !Object.values(properties).some((p: any) => p && typeof p === "object" && "title" in p)) {
      const cur = await notionHttp("GET", "/pages/" + pageId);
      const key = Object.keys(cur.properties ?? {}).find((k) => cur.properties[k]?.type === "title") ?? "Name";
      properties[key] = { title: rich(o.title) };
    }
    const page = await notionHttp("PATCH", "/pages/" + pageId, { properties });
    return o.simple === false ? page : simplifyPage(page);
  },
  async getPage(o: { pageId: unknown; simple?: boolean }) {
    const page = await notionHttp("GET", "/pages/" + notionId(o.pageId));
    return o.simple === false ? page : simplifyPage(page);
  },
  async createPage(o: { pageId: unknown; title?: unknown; simple?: boolean }) {
    const page = await notionHttp("POST", "/pages", {
      parent: { page_id: notionId(o.pageId) },
      properties: { title: { title: rich(o.title ?? "") } },
    });
    return o.simple === false ? page : simplifyPage(page);
  },
};

/* ---------- RSS / Atom ---------- */

const decode = (s: string) =>
  s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, "&").trim();
const tag = (x: string, name: string) => {
  const m = new RegExp("<" + name + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + name + ">", "i").exec(x);
  return m ? decode(m[1]) : undefined;
};

export async function rss(url: unknown) {
  const res = await fetch(String(url), { headers: { "user-agent": "n8n2app (+https://github.com/t-el/n8n2app)" } });
  if (!res.ok) throw new Error("RSS feed returned HTTP " + res.status);
  const xml = await res.text();
  const blocks = [...xml.matchAll(/<item[\s>][\s\S]*?<\/item>/gi), ...xml.matchAll(/<entry[\s>][\s\S]*?<\/entry>/gi)].map((m) => m[0]);
  return blocks.map((b) => {
    const content = tag(b, "content:encoded") ?? tag(b, "description") ?? tag(b, "content") ?? tag(b, "summary") ?? "";
    const date = tag(b, "pubDate") ?? tag(b, "published") ?? tag(b, "updated") ?? tag(b, "dc:date");
    return {
      title: tag(b, "title") ?? "",
      link: tag(b, "link") || /<link[^>]*href="([^"]+)"/i.exec(b)?.[1] || "",
      pubDate: date,
      isoDate: date && !isNaN(+new Date(date)) ? new Date(date).toISOString() : undefined,
      creator: tag(b, "dc:creator") ?? tag(b, "author"),
      content,
      contentSnippet: content.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 500),
      guid: tag(b, "guid") ?? tag(b, "id"),
    };
  });
}
