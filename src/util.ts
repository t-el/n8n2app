export const slug = (s: string) =>
  s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "workflow";

export const envName = (s: string) =>
  s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toUpperCase() || "VALUE";

export const titleCase = (s: string) =>
  s.replace(/[_\-.]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").replace(/\s+/g, " ").trim().replace(/\b\w/g, (c) => c.toUpperCase());

export const get = (o: unknown, path: string): any =>
  path.split(".").reduce<any>((a, k) => (a == null ? undefined : a[k]), o);

export const shortType = (t: string) =>
  t.replace(/^n8n-nodes-base\./, "").replace(/^@n8n\/n8n-nodes-langchain\./, "langchain.");

export const isRL = (v: unknown): v is { __rl: true; value: unknown; mode?: string; cachedResultName?: string } =>
  !!v && typeof v === "object" && (v as any).__rl === true;

export const words = (s: string) =>
  s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
