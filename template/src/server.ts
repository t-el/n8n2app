import { serve } from "@hono/node-server";

try {
  (process as any).loadEnvFile?.();
} catch {
  /* no .env file */
}

const { createApp } = await import("./app.js");
const { default: workflow } = await import("./workflow.js");
const { app, startSchedules } = createApp();
const port = Number(process.env.PORT ?? 3000);

serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? "0.0.0.0" }, (info) => {
  const base = "http://localhost:" + info.port;
  console.log("\n  ⚡ " + workflow.name + " is running (powered by n8n2app)\n");
  console.log("  UI        " + base);
  for (const t of workflow.triggers) {
    if (t.path) console.log("  " + (t.method ?? "POST").padEnd(9) + " " + base + "/webhook/" + t.path);
    if (t.kind === "schedule") console.log("  schedule  " + (t.crons ?? []).join(" | ") + "  (" + t.node + ")");
  }
  console.log("");
});
startSchedules();
