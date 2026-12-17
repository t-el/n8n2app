#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { Command, Option } from "commander";
import pc from "picocolors";
import { generate, ROOT_DIR } from "./generate.js";
import { parseWorkflow } from "./schema.js";
import { compile } from "./compile.js";
import { formatReport } from "./report.js";

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));

async function load(src: string): Promise<string> {
  if (src === "-") {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  }
  const tpl = /n8n\.io\/workflows\/(\d+)/.exec(src)?.[1] ?? (/^\d+$/.test(src) ? src : undefined);
  const url = tpl ? "https://api.n8n.io/api/templates/workflows/" + tpl : /^https?:\/\//.test(src) ? src : undefined;
  if (url) {
    const res = await fetch(url, { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error("Could not download " + url + " (HTTP " + res.status + ")");
    return res.text();
  }
  if (!fs.existsSync(src)) throw new Error("File not found: " + src);
  return fs.readFileSync(src, "utf8");
}

const program = new Command()
  .name("n8n2app")
  .description("Turn any n8n workflow into a standalone, deployable app. No n8n server required.")
  .version(pkg.version, "-v, --version")
  .argument("<workflow>", "n8n workflow JSON file, URL, n8n.io template URL/ID, or - for stdin")
  .option("-o, --out <dir>", "output directory (default: ./<workflow-name>)")
  .option("--title <title>", "app title shown in the UI")
  .addOption(new Option("--theme <theme>", "UI theme").choices(["light", "dark", "system"]))
  .option("--color <hex>", "brand color, e.g. #6366f1")
  .option("--logo <file>", "logo image to show in the UI header")
  .option("--no-ui", "API only: skip the web UI")
  .option("-f, --force", "write into a non-empty directory")
  .option("--dry-run", "only print the conversion report")
  .option("--json", "print the report as JSON")
  .action(async (src: string, o) => {
    try {
      if (o.color && !/^#?[0-9a-f]{3,8}$/i.test(o.color)) throw new Error("--color must be a hex color like #6366f1");
      const text = await load(src);
      if (o.dryRun) {
        const c = compile(parseWorkflow(text));
        if (o.json) console.log(JSON.stringify({ ...c, code: undefined }, null, 2));
        else console.log(formatReport(c) + "\n");
        return;
      }
      const r = await generate(text, { out: o.out, title: o.title, theme: o.theme, color: o.color, logo: o.logo, ui: o.ui, force: o.force });
      if (o.json) return console.log(JSON.stringify({ ...r, code: undefined }, null, 2));
      const rel0 = path.relative(process.cwd(), r.out) || ".";
      const rel = rel0.startsWith("..") ? r.out : rel0;
      console.log(formatReport(r, rel));
      console.log("\n  " + pc.bold("Next:"));
      console.log("    cd " + rel + " && cp .env.example .env && npm install && npm start");
      console.log("    " + pc.dim("then open") + " http://localhost:3000\n");
    } catch (e) {
      console.error("\n  " + pc.red("✗ ") + (e as Error).message + "\n");
      process.exitCode = 1;
    }
  });

program.parseAsync();
