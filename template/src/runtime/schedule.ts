import cron from "node-cron";
import parser from "cron-parser";
import type { TriggerDef } from "./engine.js";

export function nextRun(crons: string[] = []): string | undefined {
  let best: Date | undefined;
  for (const c of crons) {
    try {
      const d = parser.parseExpression(c, process.env.TZ ? { tz: process.env.TZ } : {}).next().toDate();
      if (!best || d < best) best = d;
    } catch {
      /* invalid expression */
    }
  }
  return best?.toISOString();
}

export function startSchedules(triggers: TriggerDef[], fire: (t: TriggerDef) => void) {
  for (const t of triggers) {
    if (t.kind !== "schedule") continue;
    for (const c of t.crons ?? []) {
      if (!cron.validate(c)) {
        console.warn("[schedule] invalid cron expression for " + t.node + ": " + c);
        continue;
      }
      cron.schedule(c, () => fire(t), process.env.TZ ? { timezone: process.env.TZ } : {});
      console.log("[schedule] " + t.node + ": " + c);
    }
  }
}
