// Renders docs/demo.svg: an animated terminal recording built from the real CLI output.
// Usage: npm run build && npm run demo
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const out = path.join(os.tmpdir(), "ai-lead-qualifier");
const cmd = "npx n8n2app examples/webhook-openai-slack.json";
const report = execFileSync(process.execPath, ["dist/cli.js", "examples/webhook-openai-slack.json", "-o", out, "--force"], { cwd: root, env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } })
  .toString()
  .replaceAll(out, "ai-lead-qualifier")
  .split("\n")
  .filter((l, i, a) => !(l.trim() === "" && (a[i - 1] ?? "").trim() === ""));

const lines = [
  { t: "$ " + cmd, type: "cmd", at: 0.4 },
  ...report.map((t, i) => ({ t, type: "out", at: 2.3 + i * 0.09 })),
];
let at = lines[lines.length - 1].at + 0.8;
lines.push({ t: "$ cd ai-lead-qualifier && npm i && npm start", type: "cmd", at });
at += 2.2;
for (const t of ["", "  ⚡ AI Lead Qualifier is running (powered by n8n2app)", "", "  UI        http://localhost:3000", "  POST      http://localhost:3000/webhook/new-lead"]) {
  lines.push({ t, type: "out", at });
  at += 0.12;
}

const W = 900, LH = 19, PAD = 18, TOP = 44;
const H = TOP + lines.length * LH + PAD;
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const color = (t) => {
  if (/^\s*⚠/.test(t) || /TODO/.test(t)) return "#fbbf24";
  if (/^\s*✓/.test(t) || /Coverage/.test(t)) return "#34d399";
  if (/^\s*⚡/.test(t)) return "#22d3ee";
  if (/^\s*⚙/.test(t)) return "#60a5fa";
  if (/n8n2app\s/.test(t)) return "#f0abfc";
  if (/http:\/\//.test(t)) return "#e4e4e7";
  return "#a1a1aa";
};
const body = lines.map((l, i) => {
  const y = TOP + (i + 1) * LH - 5;
  if (l.type === "cmd") {
    const w = (l.t.length + 1) * 7.85;
    return '<clipPath id="c' + i + '"><rect x="' + PAD + '" y="' + (y - 14) + '" height="20" width="0"><animate attributeName="width" from="0" to="' + w + '" begin="' + l.at + 's" dur="' + (l.t.length * 0.035).toFixed(2) + 's" fill="freeze"/></rect></clipPath>' +
      '<text x="' + PAD + '" y="' + y + '" clip-path="url(#c' + i + ')" fill="#e4e4e7"><tspan fill="#ff6d5a">$</tspan>' + esc(l.t.slice(1)) + "</text>";
  }
  return '<text x="' + PAD + '" y="' + y + '" fill="' + color(l.t) + '" class="o" style="animation-delay:' + l.at.toFixed(2) + 's">' + esc(l.t) + "</text>";
}).join("\n");

const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '" font-family="ui-monospace,SFMono-Regular,Menlo,Consolas,monospace" font-size="13">\n' +
  "<style>.o{opacity:0;animation:show .01s forwards}@keyframes show{to{opacity:1}}text{white-space:pre}</style>\n" +
  '<rect width="' + W + '" height="' + H + '" rx="12" fill="#18181b"/>\n' +
  '<circle cx="22" cy="20" r="6" fill="#ff5f57"/><circle cx="42" cy="20" r="6" fill="#febc2e"/><circle cx="62" cy="20" r="6" fill="#28c840"/>\n' +
  '<text x="' + W / 2 + '" y="24" fill="#71717a" text-anchor="middle" font-size="12">n8n2app — any n8n workflow → deployable app</text>\n' +
  body + "\n</svg>\n";
fs.mkdirSync(path.join(root, "docs"), { recursive: true });
fs.writeFileSync(path.join(root, "docs/demo.svg"), svg);
console.log("wrote docs/demo.svg (" + lines.length + " lines)");
