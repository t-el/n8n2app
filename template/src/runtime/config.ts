import fs from "node:fs";
import path from "node:path";
import type { FieldDef } from "./engine.js";

export interface SecretRef {
  $env: string;
  secret?: boolean;
}
export interface AppConfig {
  title?: string;
  theme?: "light" | "dark" | "system";
  color?: string;
  logo?: string | null;
  form?: { fields?: Record<string, Partial<FieldDef>> };
  steps?: { hidden?: string[]; visible?: string[] };
  ui?: { enabled?: boolean; username?: string; password?: string };
  variables?: Record<string, unknown>;
}

export const DATA_DIR = path.resolve(process.env.DATA_DIR || (process.env.VERCEL ? "/tmp/n8n2app" : "data"));
const CONFIG_PATH = path.resolve(process.env.N8N2APP_CONFIG || "n8n2app.config.json");
const SETTINGS_PATH = path.join(DATA_DIR, "settings.json");

export function loadConfig(): AppConfig {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return {};
  }
}

export const isSecretRef = (v: unknown): v is SecretRef => !!v && typeof v === "object" && typeof (v as any).$env === "string";

function overrides(): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8"));
  } catch {
    return {};
  }
}

/** Variables as the workflow sees them ($config / $vars): file values + UI edits + secrets from env. */
export function resolveVariables(cfg = loadConfig()): Record<string, unknown> {
  const o = overrides();
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cfg.variables ?? {})) {
    out[k] = isSecretRef(v) ? process.env[v.$env] ?? "" : k in o ? o[k] : v;
  }
  return out;
}

export interface VariableView {
  key: string;
  value: unknown;
  secret: boolean;
  env?: string;
  set: boolean;
  edited: boolean;
  type: string;
}

export function variablesView(cfg = loadConfig()): VariableView[] {
  const o = overrides();
  return Object.entries(cfg.variables ?? {}).map(([key, v]) => {
    if (isSecretRef(v)) {
      const set = !!process.env[v.$env];
      return { key, value: set ? "••••••••" : "", secret: true, env: v.$env, set, edited: false, type: "secret" };
    }
    const value = key in o ? o[key] : v;
    return { key, value, secret: false, set: value !== "" && value != null, edited: key in o, type: Array.isArray(v) ? "array" : v === null ? "string" : typeof v };
  });
}

/** Persist UI edits to data/settings.json. Secrets are read-only (they live in env vars). */
export function saveVariables(patch: Record<string, unknown>, cfg = loadConfig()): VariableView[] {
  const o = overrides();
  const vars = cfg.variables ?? {};
  for (const [k, raw] of Object.entries(patch ?? {})) {
    if (!(k in vars) || isSecretRef(vars[k])) continue;
    const orig = vars[k];
    let v: unknown = raw;
    if (typeof orig === "number") v = Number(raw);
    else if (typeof orig === "boolean") v = raw === true || raw === "true";
    else if (orig && typeof orig === "object" && typeof raw === "string") {
      try { v = JSON.parse(raw); } catch { v = raw; }
    }
    if (JSON.stringify(v) === JSON.stringify(orig)) delete o[k];
    else o[k] = v;
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(o, null, 2));
  return variablesView(cfg);
}

export const uiPassword = (cfg = loadConfig()) => process.env.UI_PASSWORD || cfg.ui?.password || "";
