export interface Field { name: string; in?: string; label?: string; type?: string; placeholder?: string; required?: boolean; default?: unknown }
export interface Trigger { node: string; kind: string; method?: string; path?: string; url?: string; crons?: string[]; nextRun?: string; fields: Field[] }
export interface Meta { name: string; title: string; theme: "light" | "dark" | "system"; color: string; logo: string | null; auth: boolean; variables: number; triggers: Trigger[]; steps: { name: string; type: string; todo?: string; hidden: boolean }[] }
export interface Step { node: string; type: string; status: "running" | "success" | "error" | "todo"; startedAt: string; ms: number; items: number; runIndex: number; output?: unknown; error?: string }
export interface Run { id: string; trigger: string; mode: string; status: "running" | "success" | "error"; startedAt: string; ms?: number; steps: Step[]; result?: unknown; error?: string; logs: string[]; input?: unknown }
export interface RunSummary { id: string; trigger: string; mode: string; status: Run["status"]; startedAt: string; ms?: number; error?: string; steps: number }
export interface Variable { key: string; value: unknown; secret: boolean; env?: string; set: boolean; edited: boolean; type: string }

async function j<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  if (!r.ok) throw new Error((await r.text()) || r.statusText);
  return r.json();
}

export const api = {
  meta: () => j<Meta>("/api/meta"),
  runs: () => j<RunSummary[]>("/api/runs"),
  run: (id: string) => j<Run>("/api/runs/" + id),
  start: (trigger: string, data: unknown) => j<{ id: string }>("/api/run", { method: "POST", body: JSON.stringify({ trigger, data }) }),
  settings: () => j<Variable[]>("/api/settings"),
  saveSettings: (patch: Record<string, unknown>) => j<Variable[]>("/api/settings", { method: "PUT", body: JSON.stringify(patch) }),
  health: () => fetch("/healthz").then((r) => r.ok).catch(() => false),
};
