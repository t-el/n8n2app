import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type Field, type Meta, type Run, type RunSummary, type Trigger, type Variable } from "./api";

/* ---------- small pieces ---------- */

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function highlight(v: unknown) {
  const s = esc(typeof v === "string" ? v : JSON.stringify(v, null, 2) ?? "undefined");
  if (typeof v === "string") return s;
  return s.replace(/("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false)\b|\bnull\b|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi, (m, str, colon, bool) =>
    str ? (colon ? '<span class="k">' + str + "</span>" + colon : '<span class="s">' + str + "</span>") : bool ? '<span class="b">' + m + "</span>" : m === "null" ? '<span class="z">null</span>' : '<span class="n">' + m + "</span>");
}
function Json({ value, max = "max-h-96" }: { value: unknown; max?: string }) {
  return <pre className={"json overflow-auto rounded-lg bg-zinc-100 p-3 text-xs leading-relaxed dark:bg-zinc-900 " + max} dangerouslySetInnerHTML={{ __html: highlight(value) }} />;
}
const ago = (iso: string) => {
  const s = Math.round((Date.now() - +new Date(iso)) / 1000);
  if (s < 60) return s + "s ago";
  if (s < 3600) return Math.round(s / 60) + "m ago";
  if (s < 86400) return Math.round(s / 3600) + "h ago";
  return new Date(iso).toLocaleDateString();
};
const ms = (n?: number) => (n == null ? "" : n < 1000 ? n + " ms" : (n / 1000).toFixed(2) + " s");

function Dot({ status }: { status: string }) {
  const c = status === "success" ? "bg-emerald-500" : status === "error" ? "bg-red-500" : status === "todo" ? "bg-amber-400" : "bg-sky-500 animate-pulse";
  return <span className={"inline-block h-2.5 w-2.5 shrink-0 rounded-full " + c} />;
}
function Icon({ status }: { status: string }) {
  if (status === "running") return <span className="h-4 w-4 animate-spin rounded-full border-2 border-zinc-300 border-t-[var(--brand)]" />;
  const map: Record<string, [string, string]> = { success: ["✓", "bg-emerald-500"], error: ["✗", "bg-red-500"], todo: ["!", "bg-amber-400"] };
  const [ch, bg] = map[status] ?? ["•", "bg-zinc-400"];
  return <span className={"flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-bold text-white " + bg}>{ch}</span>;
}
const card = "rounded-2xl border border-zinc-200 bg-white p-5 shadow-sm dark:border-zinc-800 dark:bg-zinc-900/60";
const btn = "inline-flex items-center gap-2 rounded-lg bg-[var(--brand)] px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:brightness-110 disabled:opacity-50";
const input = "w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm outline-none focus:border-[var(--brand)] focus:ring-2 focus:ring-[var(--brand)]/30 dark:border-zinc-700 dark:bg-zinc-950";

/* ---------- theme ---------- */

function useTheme(pref?: Meta["theme"]) {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  useEffect(() => {
    if (!pref || localStorage.getItem("n8n2app-theme")) return;
    setDark(pref === "dark" || (pref === "system" && matchMedia("(prefers-color-scheme: dark)").matches));
  }, [pref]);
  useEffect(() => document.documentElement.classList.toggle("dark", dark), [dark]);
  const toggle = () => setDark((d) => (localStorage.setItem("n8n2app-theme", d ? "light" : "dark"), !d));
  return { dark, toggle };
}

/* ---------- run panel ---------- */

function FieldInput({ f, value, onChange }: { f: Field; value: unknown; onChange: (v: unknown) => void }) {
  if (f.type === "textarea" || f.type === "json")
    return <textarea className={input + " min-h-24 font-mono"} placeholder={f.placeholder} required={f.required} value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />;
  if (f.type === "checkbox")
    return <input type="checkbox" className="h-4 w-4 accent-[var(--brand)]" checked={!!value} onChange={(e) => onChange(e.target.checked)} />;
  return <input className={input} type={f.type ?? "text"} placeholder={f.placeholder} required={f.required} value={String(value ?? "")} onChange={(e) => onChange(f.type === "number" && e.target.value !== "" ? Number(e.target.value) : e.target.value)} />;
}

function RunPanel({ meta, onStart, busy }: { meta: Meta; onStart: (t: Trigger, data: unknown) => void; busy: boolean }) {
  const [idx, setIdx] = useState(0);
  const t = meta.triggers[idx];
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [raw, setRaw] = useState(false);
  const [rawText, setRawText] = useState("{\n  \n}");
  useEffect(() => setValues(Object.fromEntries((t?.fields ?? []).map((f) => [f.name, f.default ?? (f.type === "checkbox" ? false : "")]))), [t]);
  if (!t) return null;
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (raw) {
      try { onStart(t, JSON.parse(rawText)); } catch { alert("Invalid JSON"); }
    } else {
      const data = Object.fromEntries(Object.entries(values).map(([k, v]) => {
        const f = t.fields.find((x) => x.name === k);
        if (f?.type === "json" && typeof v === "string" && v.trim()) try { return [k, JSON.parse(v)]; } catch { /* keep */ }
        return [k, v];
      }));
      onStart(t, data);
    }
  };
  const curl = t.url ? "curl -X " + (t.method ?? "POST") + " " + location.origin + t.url + (t.method !== "GET" ? " -H 'content-type: application/json' -d '" + JSON.stringify(values) + "'" : "") : "";
  return (
    <form onSubmit={submit} className={card + " space-y-4"}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">Run</h2>
        {meta.triggers.length > 1 && (
          <select className={input + " w-auto"} value={idx} onChange={(e) => setIdx(Number(e.target.value))}>
            {meta.triggers.map((x, i) => <option key={x.node} value={i}>{x.node} ({x.kind})</option>)}
          </select>
        )}
      </div>
      {t.kind === "schedule" ? (
        <div className="rounded-xl bg-zinc-100 p-4 text-sm dark:bg-zinc-800/60">
          <div className="text-zinc-500">Next scheduled run</div>
          <div className="mt-1 text-lg font-semibold">{t.nextRun ? new Date(t.nextRun).toLocaleString() : "-"}</div>
          <div className="mt-1 font-mono text-xs text-zinc-500">{(t.crons ?? []).join("  |  ")}</div>
        </div>
      ) : raw ? (
        <textarea className={input + " min-h-40 font-mono"} value={rawText} onChange={(e) => setRawText(e.target.value)} />
      ) : t.fields.length ? (
        <div className="grid gap-4 sm:grid-cols-2">
          {t.fields.map((f) => (
            <label key={f.name} className={"space-y-1.5 text-sm " + (f.type === "textarea" || f.type === "json" ? "sm:col-span-2" : "")}>
              <span className="font-medium">{f.label ?? f.name}{f.required && <span className="text-[var(--brand)]"> *</span>}</span>
              <FieldInput f={f} value={values[f.name]} onChange={(v) => setValues((s) => ({ ...s, [f.name]: v }))} />
            </label>
          ))}
        </div>
      ) : (
        <p className="text-sm text-zinc-500">This workflow takes no input. Press Run to execute it.</p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button className={btn} disabled={busy}>{busy ? "Running…" : t.kind === "schedule" ? "▶ Run now" : "▶ Run"}</button>
        {t.kind !== "schedule" && (
          <button type="button" className="text-xs text-zinc-500 underline-offset-2 hover:underline" onClick={() => setRaw((r) => !r)}>{raw ? "Use form" : "Send raw JSON"}</button>
        )}
        {t.url && <code className="ml-auto truncate rounded bg-zinc-100 px-2 py-1 text-xs text-zinc-500 dark:bg-zinc-800" title={curl}>{t.method} {t.url}</code>}
      </div>
    </form>
  );
}

/* ---------- results ---------- */

function Results({ run, meta }: { run: Run | null; meta: Meta }) {
  const [open, setOpen] = useState<string | null>(null);
  const [logs, setLogs] = useState(false);
  if (!run) return <div className={card + " py-16 text-center text-sm text-zinc-500"}>Run the workflow to see every step here, live.</div>;
  const hidden = new Set(meta.steps.filter((s) => s.hidden).map((s) => s.name));
  const steps = run.steps.filter((s) => !hidden.has(s.node));
  return (
    <div className="space-y-4">
      <div className={card}>
        <div className="mb-3 flex items-center gap-3">
          <Dot status={run.status} />
          <h2 className="text-base font-semibold">{run.status === "running" ? "Running…" : run.status === "success" ? "Result" : "Failed"}</h2>
          <span className="ml-auto text-xs text-zinc-500">{ms(run.ms)} · {new Date(run.startedAt).toLocaleTimeString()}</span>
          {run.result !== undefined && <button className="text-xs text-zinc-500 hover:text-[var(--brand)]" onClick={() => navigator.clipboard.writeText(JSON.stringify(run.result, null, 2))}>Copy</button>}
        </div>
        {run.error ? <div className="rounded-lg bg-red-50 p-3 text-sm text-red-700 dark:bg-red-950/40 dark:text-red-300">{run.error}</div>
          : run.status === "running" ? <div className="h-16 animate-pulse rounded-lg bg-zinc-100 dark:bg-zinc-800" />
          : <Json value={Array.isArray(run.result) && run.result.length === 1 ? run.result[0] : run.result} />}
      </div>
      <div className={card}>
        <h3 className="mb-3 text-sm font-semibold text-zinc-500">Steps</h3>
        <ol className="relative space-y-1">
          {steps.map((s, i) => {
            const id = s.node + "#" + s.runIndex + "#" + i;
            return (
              <li key={id}>
                <button className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800/60" onClick={() => setOpen(open === id ? null : id)}>
                  <Icon status={s.status} />
                  <span className="font-medium">{s.node}{s.runIndex > 0 && <span className="text-zinc-400"> #{s.runIndex + 1}</span>}</span>
                  <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[10px] text-zinc-500 dark:bg-zinc-800">{s.type}</span>
                  <span className="ml-auto text-xs text-zinc-500">{s.items} item{s.items === 1 ? "" : "s"} · {ms(s.ms)}</span>
                </button>
                {open === id && <div className="pb-2 pl-10">{s.error ? <div className="rounded-lg bg-red-50 p-3 text-xs text-red-700 dark:bg-red-950/40 dark:text-red-300">{s.error}</div> : <Json value={s.output} max="max-h-72" />}</div>}
              </li>
            );
          })}
        </ol>
        {run.logs.length > 0 && (
          <div className="mt-3 border-t border-zinc-200 pt-3 dark:border-zinc-800">
            <button className="text-xs text-zinc-500 hover:text-[var(--brand)]" onClick={() => setLogs((l) => !l)}>{logs ? "Hide" : "Show"} logs ({run.logs.length})</button>
            {logs && <pre className="mt-2 max-h-60 overflow-auto rounded-lg bg-zinc-950 p-3 text-xs text-zinc-200">{run.logs.join("\n")}</pre>}
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------- history ---------- */

function History({ runs, current, onPick }: { runs: RunSummary[]; current?: string; onPick: (id: string) => void }) {
  return (
    <aside className="space-y-1">
      <h3 className="px-2 pb-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">History</h3>
      {runs.length === 0 && <p className="px-2 text-sm text-zinc-500">No runs yet.</p>}
      {runs.map((r) => (
        <button key={r.id} onClick={() => onPick(r.id)} className={"flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800/60 " + (current === r.id ? "bg-zinc-100 dark:bg-zinc-800/60" : "")}>
          <Dot status={r.status} />
          <span className="truncate">{r.trigger}</span>
          <span className="ml-auto shrink-0 text-xs text-zinc-500">{ago(r.startedAt)}</span>
        </button>
      ))}
    </aside>
  );
}

/* ---------- settings ---------- */

function Settings() {
  const [vars, setVars] = useState<Variable[] | null>(null);
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => void api.settings().then(setVars).catch((e) => setErr(String(e))), []);
  if (err) return <div className={card + " text-sm text-red-600"}>{err}</div>;
  if (!vars) return <div className={card + " h-40 animate-pulse"} />;
  if (!vars.length) return <div className={card + " text-sm text-zinc-500"}>No variables. Add them under <code>variables</code> in n8n2app.config.json.</div>;
  const save = async () => {
    setVars(await api.saveSettings(draft));
    setDraft({});
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  };
  return (
    <div className={card + " space-y-4"}>
      <div>
        <h2 className="text-base font-semibold">Settings</h2>
        <p className="text-sm text-zinc-500">Variables hoisted from your workflow's Config node. Changes apply to the next run. Secrets live in environment variables and are read-only here.</p>
      </div>
      <div className="divide-y divide-zinc-200 dark:divide-zinc-800">
        {vars.map((v) => {
          const val = v.key in draft ? draft[v.key] : v.value;
          return (
            <div key={v.key} className="grid items-center gap-2 py-3 sm:grid-cols-[200px_1fr]">
              <div>
                <div className="font-mono text-sm">{v.key}</div>
                {v.secret ? <span className={"text-[11px] " + (v.set ? "text-emerald-600" : "text-red-500")}>🔒 {v.env} · {v.set ? "set" : "missing"}</span> : v.edited ? <span className="text-[11px] text-zinc-500">edited</span> : null}
              </div>
              {v.secret ? <input className={input + " cursor-not-allowed opacity-60"} value={String(v.value || "not set")} readOnly />
                : v.type === "boolean" ? <input type="checkbox" className="h-4 w-4 accent-[var(--brand)]" checked={!!val} onChange={(e) => setDraft((d) => ({ ...d, [v.key]: e.target.checked }))} />
                : v.type === "object" || v.type === "array" ? <textarea className={input + " font-mono"} value={typeof val === "string" ? val : JSON.stringify(val, null, 2)} onChange={(e) => setDraft((d) => ({ ...d, [v.key]: e.target.value }))} />
                : <input className={input} type={v.type === "number" ? "number" : "text"} value={String(val ?? "")} onChange={(e) => setDraft((d) => ({ ...d, [v.key]: e.target.value }))} />}
            </div>
          );
        })}
      </div>
      <div className="flex items-center gap-3">
        <button className={btn} disabled={!Object.keys(draft).length} onClick={save}>Save</button>
        {saved && <span className="text-sm text-emerald-600">Saved ✓</span>}
      </div>
    </div>
  );
}

/* ---------- app ---------- */

export default function App() {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [online, setOnline] = useState(true);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [run, setRun] = useState<Run | null>(null);
  const [tab, setTab] = useState<"run" | "settings">("run");
  const { dark, toggle } = useTheme(meta?.theme);

  useEffect(() => {
    api.meta().then((m) => {
      setMeta(m);
      document.title = m.title;
      document.documentElement.style.setProperty("--brand", m.color);
    });
    api.runs().then((r) => {
      setRuns(r);
      if (r[0]) api.run(r[0].id).then((x) => setRun((cur) => cur ?? x));
    });
    const h = setInterval(() => api.health().then(setOnline), 5000);
    return () => clearInterval(h);
  }, []);

  useEffect(() => {
    if (!run || run.status !== "running") return;
    const t = setTimeout(async () => {
      const r = await api.run(run.id).catch(() => null);
      if (r) setRun(r);
      if (r && r.status !== "running") api.runs().then(setRuns);
    }, 400);
    return () => clearTimeout(t);
  }, [run]);

  const start = useCallback(async (t: Trigger, data: unknown) => {
    const { id } = await api.start(t.node, data);
    setRun({ id, trigger: t.node, mode: "manual", status: "running", startedAt: new Date().toISOString(), steps: [], logs: [] });
    api.runs().then(setRuns);
  }, []);
  const pick = useCallback((id: string) => void api.run(id).then(setRun), []);
  const busy = run?.status === "running";
  const status = !online ? "error" : busy ? "running" : "success";
  const statusText = !online ? "offline" : busy ? "running" : "online";
  const todo = useMemo(() => meta?.steps.filter((s) => s.todo).length ?? 0, [meta]);

  if (!meta) return <div className="flex h-screen items-center justify-center text-sm text-zinc-500">Loading…</div>;
  return (
    <div className="mx-auto flex min-h-screen max-w-7xl flex-col px-4 sm:px-6">
      <header className="flex flex-wrap items-center gap-3 border-b border-zinc-200 py-4 dark:border-zinc-800">
        {meta.logo ? <img src={meta.logo} alt="" className="h-8 w-8 rounded-lg object-contain" />
          : <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--brand)] text-white"><svg viewBox="0 0 24 24" className="h-5 w-5" fill="currentColor"><path d="M13 2 4 14h7l-1 8 9-12h-7z" /></svg></span>}
        <h1 className="text-lg font-semibold">{meta.title}</h1>
        <span className="flex items-center gap-1.5 rounded-full border border-zinc-200 px-2.5 py-0.5 text-xs text-zinc-500 dark:border-zinc-800" title={"Server is " + statusText}><Dot status={status} />{statusText}</span>
        <nav className="ml-auto flex items-center gap-1 rounded-lg bg-zinc-100 p-1 text-sm dark:bg-zinc-900">
          {(["run", "settings"] as const).map((x) => (
            <button key={x} onClick={() => setTab(x)} className={"rounded-md px-3 py-1 capitalize " + (tab === x ? "bg-white shadow-sm dark:bg-zinc-800" : "text-zinc-500")}>{x}</button>
          ))}
        </nav>
        <button onClick={toggle} className="rounded-lg p-2 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-900" aria-label="Toggle theme">{dark ? "☀︎" : "☾"}</button>
      </header>
      {todo > 0 && <div className="mt-4 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2 text-sm text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300">{todo} step(s) are TODO stubs - they pass data through. Implement them in <code>src/workflow.ts</code>.</div>}
      {tab === "settings" ? (
        <main className="py-6"><Settings /></main>
      ) : (
        <div className="grid flex-1 gap-6 py-6 lg:grid-cols-[240px_1fr]">
          <History runs={runs} current={run?.id} onPick={pick} />
          <main className="min-w-0 space-y-6">
            <RunPanel meta={meta} onStart={start} busy={busy} />
            <Results run={run} meta={meta} />
          </main>
        </div>
      )}
      <footer className="py-6 text-center text-xs text-zinc-400">Generated with <a className="hover:text-[var(--brand)]" href="https://github.com/t-el/n8n2app">n8n2app</a></footer>
    </div>
  );
}
