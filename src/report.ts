import pc from "picocolors";
import type { CompileResult } from "./compile.js";

export function formatReport(c: CompileResult, out?: string): string {
  const L: string[] = [];
  const w = Math.min(28, Math.max(...c.nodes.map((n) => n.name.length), 8));
  const tw = Math.min(22, Math.max(...c.nodes.map((n) => n.type.length), 6));
  L.push("", "  " + pc.bold(pc.magenta("n8n2app")) + "  " + pc.bold(c.name) + (out ? pc.dim("  →  " + out) : ""), "");
  for (const n of c.nodes) {
    const icon = n.status === "todo" ? pc.yellow("⚠") : n.status === "trigger" ? pc.cyan("⚡") : n.status === "hoisted" ? pc.blue("⚙") : pc.green("✓");
    const note = n.status === "todo" ? pc.yellow("TODO: " + (n.note ?? "")) : pc.dim(n.note ?? "");
    L.push("  " + icon + " " + n.name.slice(0, w).padEnd(w) + "  " + pc.dim(n.type.slice(0, tw).padEnd(tw)) + "  " + note);
  }
  const ok = c.nodes.filter((n) => n.status !== "todo").length;
  const bar = "█".repeat(Math.round(c.coverage / 5)) + "░".repeat(20 - Math.round(c.coverage / 5));
  const col = c.coverage === 100 ? pc.green : c.coverage >= 75 ? pc.yellow : pc.red;
  L.push("", "  " + pc.bold("Coverage ") + col(bar + " " + c.coverage + "%") + pc.dim("  (" + ok + "/" + c.nodes.length + " nodes)"));
  for (const h of c.hoisted) {
    const s = h.vars.filter((v) => v.secret).length;
    L.push("  " + pc.bold("Config   ") + "hoisted \"" + h.node + "\" → " + h.vars.length + " variable(s)" + (s ? ", " + s + " secret(s) → .env" : ""));
  }
  const req = c.env.filter((e) => e.required).map((e) => e.name);
  if (req.length) L.push("  " + pc.bold("Env      ") + req.join(", "));
  const extra = c.warnings.filter((x) => !c.nodes.some((n) => n.status === "todo" && x.startsWith(n.name + ":")));
  for (const x of extra) L.push("  " + pc.yellow("! ") + pc.dim(x));
  return L.join("\n");
}
