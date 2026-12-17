import fs from "node:fs";
import path from "node:path";
import type { RunRecord } from "./engine.js";

/** Run history: in memory, mirrored to a small JSON file. */
export class RunStore {
  runs: RunRecord[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private file: string, private max = Number(process.env.N8N2APP_HISTORY ?? 100)) {
    try {
      this.runs = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const r of this.runs) if (r.status === "running") Object.assign(r, { status: "error", error: "interrupted (server restarted)" });
    } catch {
      this.runs = [];
    }
  }
  add(r: RunRecord) {
    this.runs.unshift(r);
    this.runs = this.runs.slice(0, this.max);
    this.save();
  }
  get(id: string) {
    return this.runs.find((r) => r.id === id);
  }
  list() {
    return this.runs.map(({ id, trigger, mode, status, startedAt, ms, error, steps }) => ({ id, trigger, mode, status, startedAt, ms, error, steps: steps.length }));
  }
  save() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fs.writeFileSync(this.file, JSON.stringify(this.runs));
      } catch {
        /* read-only filesystem (e.g. serverless) - keep in memory */
      }
    }, 250);
    this.timer.unref?.();
  }
}
