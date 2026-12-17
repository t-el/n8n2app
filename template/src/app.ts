import fs from "node:fs";
import path from "node:path";
import { Hono, type Context } from "hono";
import { basicAuth } from "hono/basic-auth";
import workflow from "./workflow.js";
import { runWorkflow, type Item, type TriggerDef, type WebhookResponse } from "./runtime/engine.js";
import { DATA_DIR, loadConfig, resolveVariables, saveVariables, uiPassword, variablesView } from "./runtime/config.js";
import { RunStore } from "./runtime/store.js";
import { nextRun, startSchedules } from "./runtime/schedule.js";

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".ico": "image/x-icon", ".json": "application/json", ".webp": "image/webp" };

export function createApp() {
  const app = new Hono();
  const store = new RunStore(path.join(DATA_DIR, "runs.json"));
  const PUBLIC = path.resolve(process.env.PUBLIC_DIR || "public");

  function start(t: TriggerDef, items: Item[], mode: string) {
    const { record, done } = runWorkflow(workflow, { trigger: t.node, items, mode, config: resolveVariables() });
    store.add(record);
    void done.then(() => store.save());
    return { record, done };
  }

  function testItems(t: TriggerDef, data: Record<string, any> = {}): Item[] {
    const now = new Date();
    switch (t.kind) {
      case "webhook": {
        const body: Record<string, unknown> = {}, query: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(data)) ((t.fields ?? []).find((f) => f.name === k)?.in === "query" ? query : body)[k] = v;
        return [{ json: { headers: { "content-type": "application/json" }, params: {}, query, body, webhookUrl: "/webhook/" + t.path, executionMode: "test" } }];
      }
      case "telegram": {
        const id = Number(data.chatId) || 1;
        return [{ json: { update_id: Date.now(), message: { message_id: 1, date: Math.floor(+now / 1000), text: String(data.text ?? "/start"), chat: { id, type: "private", first_name: "Test" }, from: { id, is_bot: false, first_name: "Test" } } } }];
      }
      case "form": return [{ json: { ...data, submittedAt: now.toISOString(), formMode: "test" } }];
      case "schedule": return [{ json: { timestamp: now.toISOString(), "Readable date": now.toUTCString(), "Day of week": now.toLocaleDateString("en", { weekday: "long" }), Year: now.getFullYear(), Month: now.toLocaleDateString("en", { month: "long" }), "Day of month": now.getDate(), Hour: now.getHours(), Minute: now.getMinutes(), Timezone: process.env.TZ ?? "UTC" } }];
      default: return [{ json: data.chatInput !== undefined ? { sessionId: "ui", action: "sendMessage", ...data } : data }];
    }
  }

  function respond(c: Context, r: WebhookResponse) {
    const status = (r.status ?? 200) as any;
    const headers = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k, String(v)]));
    if (r.kind === "redirect") return c.redirect(String(r.body), status);
    if (r.kind === "none") return c.body(null, status, headers);
    if (r.kind === "text") return c.text(String(r.body ?? ""), status, headers);
    return c.json((r.body ?? {}) as any, status, headers);
  }

  const matchPath = (pattern: string, p: string) => {
    const a = pattern.split("/"), b = p.split("/");
    if (a.length !== b.length) return null;
    const params: Record<string, string> = {};
    for (let i = 0; i < a.length; i++) {
      if (a[i].startsWith(":")) params[a[i].slice(1)] = decodeURIComponent(b[i]);
      else if (a[i] !== b[i]) return null;
    }
    return params;
  };

  // ---- auth (UI + API only; webhooks stay public like in n8n) ----
  app.use("*", async (c, next) => {
    const p = c.req.path;
    if (p.startsWith("/webhook") || p === "/healthz" || p.startsWith("/cron/")) return next();
    const pw = uiPassword();
    if (!pw) return next();
    return basicAuth({ username: loadConfig().ui?.username || "admin", password: pw })(c, next);
  });

  app.get("/healthz", (c) => c.json({ ok: true, workflow: workflow.name, uptime: Math.round(process.uptime()) }));

  // ---- webhooks ----
  const webhook = async (c: Context) => {
    const p = c.req.path.replace(/^\/webhook(-test)?\//, "").replace(/\/+$/, "");
    const method = c.req.method;
    let params: Record<string, string> | null = null;
    const t = workflow.triggers.find((t) => {
      if (!t.path || !["webhook", "telegram", "form"].includes(t.kind)) return false;
      if (t.method && t.method !== method && t.method !== "ALL" && !(method === "HEAD" && t.method === "GET")) return false;
      params = matchPath(t.path, p);
      return !!params;
    });
    if (!t) return c.json({ code: 404, message: "The requested webhook \"" + method + " " + p + "\" is not registered." }, 404);
    const ct = c.req.header("content-type") ?? "";
    let body: any = {};
    if (ct.includes("json")) body = await c.req.json().catch(() => ({}));
    else if (ct.includes("form")) body = await c.req.parseBody().catch(() => ({}));
    else {
      const text = await c.req.text().catch(() => "");
      if (text) body = (() => { try { return JSON.parse(text); } catch { return text; } })();
    }
    const item: Item =
      t.kind === "telegram" ? { json: body }
      : t.kind === "form" ? { json: { ...body, submittedAt: new Date().toISOString(), formMode: "production" } }
      : { json: { headers: c.req.header(), params, query: c.req.query(), body, webhookUrl: c.req.url, executionMode: "production" } };
    const { record, done } = start(t, [item], "webhook");
    if (t.responseMode === "onReceived" || t.kind === "telegram") {
      return c.json({ message: "Workflow was started", runId: record.id }, (t.responseCode ?? 200) as any);
    }
    const res = await done;
    if (record.status === "error") return c.json({ message: "Error in workflow", error: record.error, runId: record.id }, 500);
    if (res.response) return respond(c, res.response);
    const items = res.items.map((i) => i.json);
    if (t.responseData === "noData") return c.body(null, (t.responseCode ?? 200) as any);
    if (t.responseData === "allEntries") return c.json(items, (t.responseCode ?? 200) as any);
    return c.json(items[0] ?? {}, (t.responseCode ?? 200) as any);
  };
  app.all("/webhook/*", webhook);
  app.all("/webhook-test/*", webhook);

  // ---- serverless cron (Vercel) ----
  app.get("/cron/:node", async (c) => {
    const secret = process.env.CRON_SECRET;
    if (secret && c.req.header("authorization") !== "Bearer " + secret) return c.json({ error: "unauthorized" }, 401);
    const t = workflow.triggers.find((t) => t.kind === "schedule" && slug(t.node) === c.req.param("node"));
    if (!t) return c.json({ error: "unknown schedule" }, 404);
    const { record, done } = start(t, testItems(t), "schedule");
    await done;
    return c.json({ id: record.id, status: record.status, error: record.error });
  });

  // ---- API for the UI ----
  const stepHidden = (name: string) => {
    const s = loadConfig().steps ?? {};
    if (s.visible?.length) return !s.visible.includes(name);
    return (s.hidden ?? []).includes(name);
  };
  app.get("/api/meta", (c) => {
    const cfg = loadConfig();
    const overrides = cfg.form?.fields ?? {};
    return c.json({
      name: workflow.name,
      title: cfg.title || workflow.name,
      theme: cfg.theme ?? "system",
      color: cfg.color ?? "#ff6d5a",
      logo: cfg.logo ? "/" + String(cfg.logo).replace(/^\/+/, "") : null,
      auth: !!uiPassword(cfg),
      variables: Object.keys(cfg.variables ?? {}).length,
      triggers: workflow.triggers.map((t) => {
        const inferred = (t.fields ?? []).map((f) => ({ ...f, ...(overrides[f.name] ?? {}) }));
        const extra = t.kind === "webhook" || t.kind === "form" ? Object.entries(overrides).filter(([k]) => !inferred.some((f) => f.name === k)).map(([name, f]) => ({ name, in: "body", label: name, type: "text", ...f })) : [];
        return {
          node: t.node, kind: t.kind, method: t.method, path: t.path,
          url: t.path ? "/webhook/" + t.path : undefined,
          crons: t.crons, nextRun: t.kind === "schedule" ? nextRun(t.crons) : undefined,
          fields: [...inferred, ...extra].filter((f) => !f.hidden),
        };
      }),
      steps: Object.entries(workflow.nodes).map(([name, n]) => ({ name, type: n.type, todo: n.todo, hidden: stepHidden(name) })),
    });
  });
  app.post("/api/run", async (c) => {
    const b: any = await c.req.json().catch(() => ({}));
    const t = workflow.triggers.find((t) => t.node === b.trigger) ?? workflow.triggers[0];
    if (!t) return c.json({ error: "workflow has no trigger" }, 400);
    const items = Array.isArray(b.items) ? b.items.map((json: any) => ({ json })) : testItems(t, b.data ?? {});
    const { record, done } = start(t, items, "manual");
    if (b.wait) await done;
    return c.json({ id: record.id, status: record.status, ...(b.wait ? { record } : {}) });
  });
  app.get("/api/runs", (c) => c.json(store.list()));
  app.get("/api/runs/:id", (c) => {
    const r = store.get(c.req.param("id"));
    return r ? c.json(r) : c.json({ error: "not found" }, 404);
  });
  app.get("/api/settings", (c) => c.json(variablesView()));
  app.put("/api/settings", async (c) => c.json(saveVariables(await c.req.json().catch(() => ({})))));

  // ---- static UI ----
  app.get("*", (c) => {
    if (loadConfig().ui?.enabled === false) {
      return c.json({ workflow: workflow.name, endpoints: workflow.triggers.filter((t) => t.path).map((t) => t.method + " /webhook/" + t.path), api: ["POST /api/run", "GET /api/runs"] });
    }
    const rel = path.normalize(decodeURIComponent(c.req.path)).replace(/^([/\\])+/, "");
    let file = path.join(PUBLIC, rel);
    if (!file.startsWith(PUBLIC)) return c.text("Forbidden", 403);
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC, "index.html");
    if (!fs.existsSync(file)) return c.text("UI not built yet - run: npm run ui:build", 404);
    return new Response(fs.readFileSync(file), { headers: { "content-type": MIME[path.extname(file)] ?? "application/octet-stream", "cache-control": file.includes("/assets/") ? "public, max-age=31536000, immutable" : "no-cache" } });
  });

  return {
    app,
    store,
    startSchedules: () => startSchedules(workflow.triggers, (t) => void start(t, testItems(t), "schedule")),
  };
}
