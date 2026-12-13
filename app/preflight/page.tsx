"use client";

import { ChangeEvent, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";

type Severity = "error" | "warning" | "note";
interface Diagnostic { code: string; severity: Severity; title: string; message: string; objectIndex: number | null }
interface PreflightReport {
  schemaVersion: number;
  preflightVersion: string;
  generatedAt: string;
  status: "PASS" | "REVIEW" | "BLOCKED";
  hygieneScore: number;
  counts: { errors: number; warnings: number; notes: number };
  input: { format: string; bytes: number; sha256: string; levelId: string | null; name: string | null; creator: string | null };
  metadata: { levelId: string | null; name: string | null; creator: string | null; creatorId: string | null; difficulty: string | null; officialSongId: string | null; levelVersion: string | null; gameVersion: string | null; customSongId: string | null };
  stats: {
    objects: number; uniqueObjectIds: number; exactDuplicateObjects: number;
    objectTypes: { id: number; count: number }[];
    bounds: { xMin: number; xMax: number; yMin: number; yMax: number; width: number; height: number };
    densityPer1000X: number | null;
    groups: { assigned: number; referenced: number; danglingTargets: number[]; unreferencedMemberships: number[]; objectsWithGroups: number };
    triggerLikeObjects: number; missingCoordinates: number;
  };
  diagnostics: Diagnostic[];
  limitations: string[];
}
interface Comparison {
  changed: boolean;
  objects: { before: number; after: number; delta: number };
  objectTypesChanged: number;
  typeChanges: { id: number; before: number; after: number; delta: number }[];
  duplicateObjects: { before: number; after: number; delta: number };
  groupCounts: { before: number; after: number; delta: number };
}
interface AnalysisResponse { success: boolean; report: PreflightReport; comparison: Comparison | null; markdown: string; sarif: unknown }
interface InsightResponse { configured: boolean; reports: number; issueTotals: { code: string; occurrences: number }[] }

const SAMPLE = "kA1,0,kA2,0,kA4,0,kA6,0;1,1,2,0,3,15;1,2,2,30,3,15;";

function pretty(value: number): string { return new Intl.NumberFormat("en-US").format(value); }
function deltaText(delta: number): string { return `${delta > 0 ? "+" : ""}${pretty(delta)}`; }
function saveFile(name: string, contents: string, type: string): void {
  const url = URL.createObjectURL(new Blob([contents], { type }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function severityClass(severity: Severity): string {
  if (severity === "error") return "border-red-500/35 bg-red-500/10 text-red-300";
  if (severity === "warning") return "border-amber-500/35 bg-amber-500/10 text-amber-200";
  return "border-slate-500/30 bg-slate-500/10 text-slate-300";
}

export default function PreflightPage(): React.ReactElement {
  const [data, setData] = useState("");
  const [baseline, setBaseline] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [maxObjects, setMaxObjects] = useState("80000");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<AnalysisResponse | null>(null);
  const [contribute, setContribute] = useState(false);
  const [notifyState, setNotifyState] = useState<"idle" | "sending" | "sent" | "error">("idle");
  const [notifyMessage, setNotifyMessage] = useState("");
  const [insights, setInsights] = useState<InsightResponse | null>(null);

  useEffect(() => {
    let alive = true;
    fetch("/api/preflight/insights", { cache: "no-store" })
      .then((response) => response.json())
      .then((payload: InsightResponse) => { if (alive) setInsights(payload); })
      .catch(() => { if (alive) setInsights({ configured: false, reports: 0, issueTotals: [] }); });
    return () => { alive = false; };
  }, []);

  const run = useCallback(async (): Promise<void> => {
    if (!file && !data.trim()) {
      setError("Paste a level string or choose a .gmd / .gdlvl file first.");
      return;
    }
    setLoading(true);
    setError("");
    setResult(null);
    setNotifyState("idle");
    setNotifyMessage("");
    try {
      const form = new FormData();
      if (file) form.set("file", file);
      else form.set("data", data);
      if (baseline.trim()) form.set("baseline", baseline);
      form.set("maxObjects", maxObjects);
      const response = await fetch("/api/preflight", { method: "POST", body: form });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Preflight failed.");
      setResult(payload as AnalysisResponse);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Unexpected preflight error.");
    } finally {
      setLoading(false);
    }
  }, [file, data, baseline, maxObjects]);

  const onFileChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    const next = event.target.files?.[0] ?? null;
    setFile(next);
    if (next) setData("");
    setResult(null);
    setError("");
  }, []);

  const copyMarkdown = useCallback(async (): Promise<void> => {
    if (!result) return;
    try { await navigator.clipboard.writeText(result.markdown); }
    catch { setError("Clipboard access was blocked. Download the Markdown report instead."); }
  }, [result]);

  const contributeReport = useCallback(async (): Promise<void> => {
    if (!result || !contribute) return;
    setNotifyState("sending");
    setNotifyMessage("");
    try {
      const response = await fetch("/api/preflight/notify", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ report: result.report }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || "Community relay failed.");
      setNotifyState("sent");
      setNotifyMessage(payload.message || "Contribution sent.");
      const refresh = await fetch("/api/preflight/insights", { cache: "no-store" });
      if (refresh.ok) setInsights(await refresh.json());
    } catch (cause) {
      setNotifyState("error");
      setNotifyMessage(cause instanceof Error ? cause.message : "Community relay failed.");
    }
  }, [result, contribute]);

  const issueUrl = useMemo(() => {
    if (!result) return "https://github.com/theogitty/GDEX/issues/new";
    const title = `[Preflight] ${result.report.status}: ${result.report.metadata.name || "Level QA report"}`;
    const body = result.markdown;
    return `https://github.com/theogitty/GDEX/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
  }, [result]);

  const report = result?.report;
  const statusTone = report?.status === "PASS" ? "text-emerald-300 border-emerald-500/35 bg-emerald-500/10" : report?.status === "BLOCKED" ? "text-red-300 border-red-500/35 bg-red-500/10" : "text-amber-200 border-amber-500/35 bg-amber-500/10";
  const maxTypeCount = Math.max(1, ...(report?.stats.objectTypes.map((item) => item.count) ?? [1]));

  return (
    <main className="min-h-screen bg-[var(--bg-primary)] text-[var(--text-primary)]">
      <div className="max-w-7xl mx-auto px-4 py-7 sm:py-10">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-8">
          <Link href="/" className="text-sm text-[var(--text-muted)] hover:text-[var(--accent)] transition-colors">← Back to GDEX</Link>
          <a href="https://github.com/theogitty/GDEX" target="_blank" rel="noreferrer" className="text-xs text-[var(--text-muted)] hover:text-[var(--accent)]">Open-source checks · GitHub</a>
        </div>

        <section className="mb-8 max-w-4xl">
          <div className="inline-flex items-center gap-2 rounded-full border border-[var(--border)] bg-[var(--bg-secondary)] px-3 py-1 text-[11px] uppercase tracking-[0.2em] text-[var(--accent)] font-semibold">GDEX · Creator tools</div>
          <h1 className="mt-4 text-3xl sm:text-5xl font-black tracking-tight">Level <span className="text-[var(--accent)]">Preflight</span></h1>
          <p className="mt-3 text-sm sm:text-base leading-relaxed text-[var(--text-secondary)] max-w-3xl">A static quality gate for Geometry Dash level files. Catch malformed objects, suspicious duplicates, broken-looking group references, coordinate outliers and risky object counts before sharing or publishing.</p>
          <p className="mt-2 text-xs text-[var(--text-muted)]">It does not simulate gameplay or certify that a level is possible, sync-safe, rate-worthy or Demonlist-eligible.</p>
        </section>

        <div className="grid xl:grid-cols-[minmax(0,1.1fr)_minmax(360px,0.9fr)] gap-5 items-start">
          <section className="space-y-5">
            <div className="gd-card p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                <div>
                  <h2 className="gd-title text-lg">01 / Source level</h2>
                  <p className="text-xs text-[var(--text-muted)] mt-1">Paste a level string, or import an exported file.</p>
                </div>
                <button onClick={() => { setData(SAMPLE); setFile(null); setResult(null); setError(""); }} className="text-xs rounded-lg border border-[var(--border)] px-3 py-2 hover:border-[var(--accent)] hover:text-[var(--accent)]">Load sample</button>
              </div>
              <textarea value={data} onChange={(event) => { setData(event.target.value); setFile(null); setResult(null); }} placeholder="Paste the compressed level string or expanded inner level string here…" rows={8} spellCheck={false} className="w-full rounded-xl border border-[var(--border)] bg-[var(--bg-input)] p-3 text-xs font-mono leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent)] resize-y" />
              <div className="mt-3 grid sm:grid-cols-[1fr_auto] gap-3 items-end">
                <label className="block">
                  <span className="block text-xs text-[var(--text-muted)] mb-2">Or choose a file (.gmd, .gdlvl, .xml, .txt)</span>
                  <input type="file" accept=".gmd,.gdlvl,.xml,.txt,application/xml,text/plain" onChange={onFileChange} className="block w-full text-xs text-[var(--text-secondary)] file:mr-3 file:rounded-lg file:border-0 file:bg-[var(--bg-hover)] file:px-3 file:py-2 file:text-xs file:font-semibold file:text-[var(--text-primary)] hover:file:bg-[var(--border)]" />
                  {file && <span className="mt-1 block text-[11px] text-[var(--accent)]">Selected: {file.name} · {pretty(file.size)} bytes</span>}
                </label>
                <label className="block">
                  <span className="block text-xs text-[var(--text-muted)] mb-2">Object review threshold</span>
                  <select value={maxObjects} onChange={(event) => setMaxObjects(event.target.value)} className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-input)] px-3 py-2 text-xs">
                    <option value="50000">50,000 objects</option><option value="80000">80,000 objects</option><option value="100000">100,000 objects</option><option value="150000">150,000 objects</option><option value="200000">200,000 objects</option>
                  </select>
                </label>
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <button onClick={run} disabled={loading || (!file && !data.trim())} className="gd-button-primary rounded-xl px-5 py-3 text-sm font-bold disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-2">{loading ? <><span className="animate-spin">◌</span> Analysing…</> : <>Run preflight <span aria-hidden>→</span></>}</button>
                <span className="text-[11px] text-[var(--text-muted)]">12 scans/min · 10 MB maximum · no account required</span>
              </div>
              {error && <div role="alert" className="mt-3 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">{error}</div>}
            </div>

            <div className="gd-card p-4 sm:p-5">
              <h2 className="gd-title text-lg">02 / Version comparison <span className="text-xs font-normal text-[var(--text-muted)]">optional</span></h2>
              <p className="text-xs text-[var(--text-muted)] mt-1 mb-3">Paste the previous version. Preflight compares fingerprints, object counts and object-type totals. It does not infer exact gameplay changes.</p>
              <textarea value={baseline} onChange={(event) => setBaseline(event.target.value)} placeholder="Paste a previous plain/compressed level string to compare versions…" rows={4} spellCheck={false} className="w-full rounded-xl border border-[var(--border)] bg-[var(--bg-input)] p-3 text-xs font-mono leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent)] resize-y" />
            </div>

            <div className="gd-card p-4 sm:p-5">
              <div className="flex items-center justify-between gap-2 mb-2"><h2 className="gd-title text-lg">Community signal</h2><span className="text-[10px] uppercase tracking-widest text-[var(--text-muted)]">Cloudflare D1</span></div>
              {insights?.configured ? <>
                <div className="text-3xl font-black text-[var(--accent)]">{pretty(insights.reports)}</div>
                <p className="text-xs text-[var(--text-muted)] mb-3">anonymous opt-in reports contributed across the community</p>
                {insights.issueTotals.length ? <div className="space-y-2">{insights.issueTotals.slice(0, 6).map((item) => <div key={item.code} className="flex items-center justify-between text-xs"><span className="font-mono text-[var(--text-secondary)]">{item.code}</span><span className="tabular-nums text-[var(--text-primary)]">{pretty(item.occurrences)}</span></div>)}</div> : <p className="text-xs text-[var(--text-muted)]">No aggregate checks have been submitted yet.</p>}
              </> : <p className="text-xs text-[var(--text-muted)] leading-relaxed">The shared diagnostics endpoint is not configured yet. When enabled, it stores only aggregate rule counts and object-count buckets—not level strings, level IDs, creator names, fingerprints, or object placements.</p>}
            </div>
          </section>

          <section className="space-y-5">
            {!report ? <div className="gd-card p-6 sm:p-8 min-h-72 flex flex-col justify-center">
              <div className="text-4xl text-[var(--accent)] mb-4">⌁</div>
              <h2 className="gd-title text-xl">Your report will appear here</h2>
              <p className="text-sm leading-relaxed text-[var(--text-muted)] mt-2">The checker decodes the export, parses each object property pair, validates core fields, builds group-reference heuristics, calculates structural metrics and emits JSON/SARIF/Markdown outputs.</p>
              <div className="grid grid-cols-2 gap-2 mt-6 text-xs">
                {[["Format","GMD / GDLVL / string"],["Analysis","Local structure"],["CI output","SARIF 2.1.0"],["Storage","No level data" ]].map(([a,b]) => <div key={a} className="rounded-lg bg-[var(--bg-secondary)] p-3"><div className="text-[var(--text-muted)]">{a}</div><div className="mt-1 font-semibold">{b}</div></div>)}
              </div>
            </div> : <>
              <div className="gd-card p-4 sm:p-5">
                <div className="flex items-start justify-between gap-3">
                  <div><p className="text-[10px] uppercase tracking-[0.18em] text-[var(--text-muted)]">Preflight verdict</p><h2 className="mt-1 text-2xl font-black">{report.status}</h2><p className="mt-1 text-xs text-[var(--text-muted)]">{report.metadata.name || "Untitled / local level"}{report.metadata.creator ? ` · by ${report.metadata.creator}` : ""}</p></div>
                  <div className={`rounded-xl border px-3 py-2 text-center ${statusTone}`}><div className="text-2xl font-black tabular-nums">{report.hygieneScore}</div><div className="text-[9px] uppercase tracking-widest">hygiene</div></div>
                </div>
                <div className="grid grid-cols-3 gap-2 mt-5">
                  {[ [report.counts.errors,"Errors","text-red-300"],[report.counts.warnings,"Warnings","text-amber-200"],[report.counts.notes,"Notes","text-slate-300"] ].map(([value,label,tone]) => <div key={String(label)} className="rounded-xl bg-[var(--bg-secondary)] p-3"><div className={`text-xl font-black tabular-nums ${tone}`}>{value}</div><div className="text-[10px] text-[var(--text-muted)] mt-1">{label}</div></div>)}
                </div>
                <div className="mt-4 grid grid-cols-2 gap-2 text-xs">
                  <div className="rounded-lg border border-[var(--border)] p-3"><div className="text-[var(--text-muted)]">Objects</div><div className="font-bold text-lg mt-1">{pretty(report.stats.objects)}</div></div>
                  <div className="rounded-lg border border-[var(--border)] p-3"><div className="text-[var(--text-muted)]">Unique object IDs</div><div className="font-bold text-lg mt-1">{pretty(report.stats.uniqueObjectIds)}</div></div>
                  <div className="rounded-lg border border-[var(--border)] p-3"><div className="text-[var(--text-muted)]">Group IDs assigned</div><div className="font-bold text-lg mt-1">{pretty(report.stats.groups.assigned)}</div></div>
                  <div className="rounded-lg border border-[var(--border)] p-3"><div className="text-[var(--text-muted)]">Exact duplicate records</div><div className="font-bold text-lg mt-1">{pretty(report.stats.exactDuplicateObjects)}</div></div>
                </div>
                <div className="mt-4 text-[10px] text-[var(--text-muted)] break-all">SHA-256 · {report.input.sha256}</div>
              </div>

              <div className="gd-card p-4 sm:p-5">
                <h3 className="gd-title">Object distribution</h3>
                <p className="text-[11px] text-[var(--text-muted)] mt-1 mb-4">Most common object IDs in the imported level.</p>
                <div className="space-y-3">{report.stats.objectTypes.slice(0, 8).map((item) => <div key={item.id} className="grid grid-cols-[48px_1fr_52px] gap-2 items-center text-xs"><span className="font-mono text-[var(--text-secondary)]">#{item.id}</span><div className="h-2 rounded-full overflow-hidden bg-[var(--bg-input)]"><div className="h-full rounded-full bg-[var(--accent)]" style={{ width: `${Math.max(2, item.count / maxTypeCount * 100)}%` }} /></div><span className="text-right tabular-nums text-[var(--text-muted)]">{pretty(item.count)}</span></div>)}</div>
                <div className="mt-4 grid grid-cols-2 gap-3 text-xs"><div><span className="text-[var(--text-muted)] block">X span</span><b>{pretty(Math.round(report.stats.bounds.width))} units</b></div><div><span className="text-[var(--text-muted)] block">Y span</span><b>{pretty(Math.round(report.stats.bounds.height))} units</b></div><div><span className="text-[var(--text-muted)] block">Groups referenced</span><b>{pretty(report.stats.groups.referenced)}</b></div><div><span className="text-[var(--text-muted)] block">Trigger-like objects*</span><b>{pretty(report.stats.triggerLikeObjects)}</b></div></div>
                <p className="mt-3 text-[10px] text-[var(--text-muted)]">*Heuristic count based on a small set of group/trigger properties.</p>
              </div>

              {result.comparison && <div className="gd-card p-4 sm:p-5"><h3 className="gd-title">Version delta</h3><div className="grid grid-cols-2 gap-3 mt-3"><div><div className="text-xs text-[var(--text-muted)]">Object count</div><div className="text-xl font-bold">{pretty(result.comparison.objects.before)} → {pretty(result.comparison.objects.after)}</div><div className="text-xs text-[var(--accent)]">{deltaText(result.comparison.objects.delta)}</div></div><div><div className="text-xs text-[var(--text-muted)]">Object-type buckets changed</div><div className="text-xl font-bold">{pretty(result.comparison.objectTypesChanged)}</div><div className="text-xs text-[var(--text-muted)]">of the top 15 per version</div></div></div></div>}

              <div className="gd-card p-4 sm:p-5">
                <div className="flex items-center justify-between gap-2 mb-3"><h3 className="gd-title">Diagnostics</h3><span className="text-[10px] text-[var(--text-muted)]">{report.diagnostics.length} checks</span></div>
                {report.diagnostics.length ? <div className="space-y-2 max-h-[420px] overflow-auto pr-1">{report.diagnostics.map((item, index) => <div key={`${item.code}-${index}`} className={`rounded-xl border p-3 ${severityClass(item.severity)}`}><div className="flex flex-wrap items-center justify-between gap-2"><div className="text-xs font-bold">{item.title}</div><span className="font-mono text-[10px]">{item.code}</span></div><p className="text-xs mt-1 leading-relaxed opacity-90">{item.message}</p>{item.objectIndex !== null && <div className="text-[10px] mt-2 opacity-70">Object record #{item.objectIndex}</div>}</div>)}</div> : <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-sm text-emerald-200">No structural issues detected by the current rule set.</div>}
              </div>

              <div className="gd-card p-4 sm:p-5">
                <h3 className="gd-title mb-3">Export and connect</h3>
                <div className="grid grid-cols-2 gap-2">
                  <button onClick={() => saveFile("gd-preflight-report.json", JSON.stringify({ report: result.report, comparison: result.comparison }, null, 2), "application/json")} className="rounded-lg border border-[var(--border)] p-3 text-xs hover:border-[var(--accent)]">Download JSON</button>
                  <button onClick={() => saveFile("gd-preflight.sarif", JSON.stringify(result.sarif, null, 2), "application/sarif+json")} className="rounded-lg border border-[var(--border)] p-3 text-xs hover:border-[var(--accent)]">Download SARIF</button>
                  <button onClick={() => saveFile("gd-preflight-report.md", result.markdown, "text/markdown;charset=utf-8")} className="rounded-lg border border-[var(--border)] p-3 text-xs hover:border-[var(--accent)]">Download Markdown</button>
                  <button onClick={copyMarkdown} className="rounded-lg border border-[var(--border)] p-3 text-xs hover:border-[var(--accent)]">Copy report</button>
                </div>
                <a href={issueUrl} target="_blank" rel="noreferrer" className="mt-2 block text-center rounded-lg bg-[var(--bg-hover)] border border-[var(--border)] p-3 text-xs hover:border-[var(--accent)] hover:text-[var(--accent)]">Create GitHub issue from report ↗</a>
                <div className="mt-4 pt-4 border-t border-[var(--border)]">
                  <label className="flex gap-2 items-start text-xs leading-relaxed text-[var(--text-secondary)]"><input type="checkbox" checked={contribute} onChange={(event) => setContribute(event.target.checked)} className="mt-0.5 accent-[var(--accent)]"/><span><b>Contribute anonymous diagnostics.</b> Share only the status, object-count bucket and diagnostic rule codes to help identify common structural issues. No level data, IDs, creator names, fingerprints or object placements are sent.</span></label>
                  <button onClick={contributeReport} disabled={!contribute || notifyState === "sending"} className="mt-3 w-full rounded-lg border border-[var(--accent)]/50 px-3 py-3 text-xs font-semibold text-[var(--accent)] hover:bg-[var(--accent)]/10 disabled:opacity-40 disabled:cursor-not-allowed">{notifyState === "sending" ? "Sending aggregate counters…" : notifyState === "sent" ? "Contribution sent" : "Share aggregate diagnostics with the community"}</button>
                  {notifyMessage && <p role="status" className={`text-[11px] mt-2 ${notifyState === "error" ? "text-amber-300" : "text-emerald-300"}`}>{notifyMessage}</p>}
                </div>
              </div>
            </>}
          </section>
        </div>
        <footer className="mt-10 pt-5 border-t border-[var(--border)] flex flex-wrap justify-between gap-3 text-[10px] text-[var(--text-muted)]">
          <span>GDEX Preflight · v1.0.0 · unofficial community tooling</span>
          <span>Level data is processed for this request and is not persisted by the analyzer.</span>
        </footer>
      </div>
    </main>
  );
}
