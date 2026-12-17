import fs from "node:fs";
import path from "node:path";
import { Buffer } from "node:buffer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { load, mockFetch } from "./helpers.js";

afterEach(() => vi.unstubAllGlobals());
const hook = (body: unknown) => [{ json: { headers: {}, params: {}, query: {}, body } }];

const router = await load("lead-router-if-switch.json");
const ai = await load("webhook-openai-slack.json");
const tg = await load("telegram-bot.json");
const hoist = await load("config-hoist.json");
const rss = await load("rss-digest-gmail.json");
const sheets = await load("sheets-logger.json");

describe("Lead Router (IF / Switch / Merge / Code)", () => {
  const { wf, rt } = router;
  it.each([
    [{ score: 90, country: "us" }, "us-sales"],
    [{ score: 80, country: "fr" }, "emea-sales"],
    [{ score: 75, country: "br" }, "global-sales"],
    [{ score: 10, country: "us" }, "nurture"],
  ])("routes %j to %s", async (body, team) => {
    const r = await rt.runWorkflow(wf, { items: hook({ name: "Ada", email: " ADA@X.IO ", ...body }) }).done;
    expect(r.record.status, r.record.error).toBe("success");
    const out = r.items[0].json;
    expect(out.team).toBe(team);
    expect(out.email).toBe("ada@x.io");
    expect(out.tag).toBe(team + ":" + body.country.toUpperCase());
    expect(out.routedAt).toMatch(/^\d{4}-/);
  });
  it("records a timeline step for every executed node", async () => {
    const { record } = await rt.runWorkflow(wf, { items: hook({ score: 10, country: "us" }) }).done;
    expect(record.steps.map((s: any) => s.node)).toEqual(["Webhook", "Normalize", "High score?", "Nurture", "Merge", "Finalize"]);
    expect(record.steps.every((s: any) => s.status === "success" && s.ms >= 0)).toBe(true);
  });
});

describe("AI Lead Qualifier (Webhook -> OpenAI -> Slack -> Respond)", () => {
  it("calls OpenAI and Slack and builds the webhook response", async () => {
    process.env.OPENAI_API_KEY = "sk-test";
    process.env.SLACK_BOT_TOKEN = "xoxb-test";
    const m = mockFetch([
      [/openai\.com/, () => ({ choices: [{ index: 0, message: { role: "assistant", content: '{"score":8,"summary":"Strong fit"}' }, finish_reason: "stop" }] })],
      [/slack\.com/, () => ({ ok: true, ts: "1.2" })],
    ]);
    vi.stubGlobal("fetch", m.fn);
    const r = await ai.rt.runWorkflow(ai.wf, { items: hook({ name: "Ada", company: "Acme", email: "a@acme.io", message: "Need 50 seats" }) }).done;
    expect(r.record.status, r.record.error).toBe("success");
    expect(r.response).toEqual({ kind: "json", body: { ok: true, score: 8, summary: "Strong fit" }, status: 200, headers: {} });
    expect(m.calls[0].headers.authorization).toBe("Bearer sk-test");
    expect(m.calls[0].body.response_format).toEqual({ type: "json_object" });
    expect(m.calls[0].body.messages[1].content).toContain("Ada from Acme");
    expect(m.calls[1].body.channel).toBe("#sales");
    expect(m.calls[1].body.text).toContain("scored 8/10");
  });
  it("fails the run with a clear error when a credential is missing", async () => {
    delete process.env.OPENAI_API_KEY;
    const r = await ai.rt.runWorkflow(ai.wf, { items: hook({}) }).done;
    expect(r.record.status).toBe("error");
    expect(r.record.error).toMatch(/OpenAI: Missing environment variable OPENAI_API_KEY/);
  });
});

describe("Telegram AI Assistant (Switch + LLM chain)", () => {
  const msg = (text: string) => [{ json: { message: { message_id: 7, text, chat: { id: 42 }, from: { first_name: "Ada" } } } }];
  it("answers /start", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "123:abc";
    const m = mockFetch([[/api\.telegram\.org/, () => ({ ok: true, result: {} })]]);
    vi.stubGlobal("fetch", m.fn);
    const r = await tg.rt.runWorkflow(tg.wf, { items: msg("/start") }).done;
    expect(r.record.status, r.record.error).toBe("success");
    expect(m.calls).toHaveLength(1);
    expect(m.calls[0].url).toBe("https://api.telegram.org/bot123:abc/sendMessage");
    expect(m.calls[0].body).toEqual({ chat_id: 42, text: "👋 Hi Ada! Ask me anything." });
  });
  it("routes free text through the LLM and replies", async () => {
    process.env.TELEGRAM_BOT_TOKEN = "123:abc";
    process.env.OPENAI_API_KEY = "sk-test";
    const m = mockFetch([
      [/openai\.com/, () => ({ choices: [{ message: { content: "Paris." } }] })],
      [/api\.telegram\.org/, () => ({ ok: true, result: {} })],
    ]);
    vi.stubGlobal("fetch", m.fn);
    const r = await tg.rt.runWorkflow(tg.wf, { items: msg("Capital of France?") }).done;
    expect(r.record.status, r.record.error).toBe("success");
    expect(m.calls[0].body.messages[0].role).toBe("system");
    expect(m.calls[0].body.model).toBe("gpt-4o-mini");
    expect(m.calls[1].body).toEqual({ chat_id: 42, text: "Paris.", reply_to_message_id: 7 });
  });
});

describe("GitHub Issue Digest (hoisted Config, HTTP, Loop, Wait, Aggregate)", () => {
  it("reads hoisted variables and secrets at runtime", async () => {
    process.env.GITHUB_TOKEN = "ghp_live";
    const issues = Array.from({ length: 5 }, (_, i) => ({ title: "Bug " + i, html_url: "https://x/" + i, user: { login: "dev" + i } }));
    const m = mockFetch([[/api\.github\.com/, () => issues]]);
    vi.stubGlobal("fetch", m.fn);
    const { resolveVariables } = await import(path.join(hoist.out, "src/runtime/config.ts"));
    const config = resolveVariables(JSON.parse(fs.readFileSync(path.join(hoist.out, "n8n2app.config.json"), "utf8")));
    const r = await hoist.rt.runWorkflow(hoist.wf, { config }).done;
    expect(r.record.status, r.record.error).toBe("success");
    expect(m.calls[0].url).toBe("https://api.github.com/repos/n8n-io/n8n/issues?per_page=5&labels=bug");
    expect(m.calls[0].headers.authorization).toBe("Bearer ghp_live");
    expect(r.items[0].json).toMatchObject({ repo: "n8n-io/n8n", count: 5 });
    expect(r.items[0].json.text).toContain("• Bug 4 (@dev4)");
    expect(r.record.steps.filter((s: any) => s.node === "Loop Over Items")).toHaveLength(4);
  });
});

describe("Daily HN Digest (Schedule, RSS, Limit, Code, Gmail, Notion)", () => {
  it("sends an HTML email and creates a Notion database page", async () => {
    process.env.GOOGLE_ACCESS_TOKEN = "ya29.test";
    process.env.NOTION_TOKEN = "secret_test";
    const items = Array.from({ length: 12 }, (_, i) => "<item><title>Story " + i + " &amp; more</title><link>https://n/" + i + "</link><pubDate>Tue, 10 Jun 2025 10:00:00 GMT</pubDate></item>").join("");
    const m = mockFetch([
      [/hnrss\.org/, () => "<rss><channel>" + items + "</channel></rss>"],
      [/gmail\.googleapis\.com/, () => ({ id: "m1", threadId: "t1", labelIds: ["SENT"] })],
      [/api\.notion\.com\/v1\/databases\//, () => ({ object: "database", properties: { Name: { id: "t", type: "title", title: {} } } })],
      [/api\.notion\.com\/v1\/pages$/, (c) => ({
        object: "page", id: "page-1", url: "https://www.notion.so/page-1",
        properties: { Name: { type: "title", title: [{ plain_text: c.body.properties.Name.title[0].text.content, text: { content: c.body.properties.Name.title[0].text.content } }] } },
      })],
    ]);
    vi.stubGlobal("fetch", m.fn);
    const r = await rss.rt.runWorkflow(rss.wf).done;
    expect(r.record.status, r.record.error).toBe("success");
    const mail = m.calls.find((c) => c.url.includes("gmail"))!;
    expect(mail.headers.authorization).toBe("Bearer ya29.test");
    const raw = Buffer.from(mail.body.raw, "base64url").toString("utf8");
    expect(raw).toContain("To: me@example.com");
    expect(raw).toContain("Content-Type: text/html");
    const html = Buffer.from(raw.split("\r\n\r\n")[1], "base64").toString("utf8");
    expect(html.match(/<li>/g)).toHaveLength(10);
    expect(html).toContain("Story 0 & more");
    const notion = m.calls.find((c) => c.method === "POST" && /api\.notion\.com\/v1\/pages$/.test(c.url))!;
    expect(notion.headers.authorization).toBe("Bearer secret_test");
    expect(notion.headers["notion-version"]).toBeTruthy();
    expect(notion.body.parent).toEqual({ database_id: "abc123" });
    expect(notion.body.properties.Name.title[0].text.content).toMatch(/^HN digest/);
    const notionStep = r.record.steps.find((s: any) => s.node === "Save to Notion");
    expect(notionStep?.status).toBe("success");
    expect(notionStep?.output?.[0]).toMatchObject({ id: "page-1", name: expect.stringMatching(/^HN digest/) });
  });
});

describe("Contact Form Logger (Google Sheets + Airtable)", () => {
  it("appends to the sheet using its header row and creates an Airtable record", async () => {
    process.env.GOOGLE_ACCESS_TOKEN = "ya29.test";
    process.env.AIRTABLE_TOKEN = "pat.test";
    const m = mockFetch([
      [/1%3A1/, () => ({ values: [["Email", "Name", "Message", "Received"]] })],
      [/:append/, () => ({ updates: { updatedRows: 1 } })],
      [/airtable\.com/, (c) => ({ id: "rec1", createdTime: "2025-01-01", fields: c.body.fields })],
    ]);
    vi.stubGlobal("fetch", m.fn);
    const r = await sheets.rt.runWorkflow(sheets.wf, { items: hook({ name: "Ada", email: "ada@x.io", message: "Hi" }) }).done;
    expect(r.record.status, r.record.error).toBe("success");
    const append = m.calls.find((c) => c.url.includes(":append"))!;
    expect(append.url).toContain("1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/values/'Leads'!A1:append");
    expect(append.body.values[0].slice(0, 3)).toEqual(["ada@x.io", "Ada", "Hi"]);
    const at = m.calls.find((c) => c.url.includes("airtable"))!;
    expect(at.url).toBe("https://api.airtable.com/v0/appXYZ123/tblContacts");
    expect(at.headers.authorization).toBe("Bearer pat.test");
    expect(at.body).toEqual({ fields: { Name: "Ada", Email: "ada@x.io", Notes: "Hi" }, typecast: true });
    expect(r.items[0].json.id).toBe("rec1");
  });
});
