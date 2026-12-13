import { NextRequest, NextResponse } from "next/server";
import { checkRateLimit, rateLimitResponse } from "@/lib/rateLimit";

export const runtime = "nodejs";

export async function POST(request: NextRequest): Promise<NextResponse> {
  const limit = checkRateLimit(request, "preflight-notify", { windowMs: 60_000, max: 3 });
  if (!limit.ok) return rateLimitResponse(limit);

  const relayUrl = process.env.PREFLIGHT_RELAY_URL;
  const relayToken = process.env.PREFLIGHT_RELAY_TOKEN;
  if (!relayUrl || !relayToken) {
    return NextResponse.json({ error: "Community reporting is not configured yet. The site owner must set PREFLIGHT_RELAY_URL and PREFLIGHT_RELAY_TOKEN." }, { status: 503 });
  }

  let body: unknown;
  try { body = await request.json(); }
  catch { return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 }); }
  if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid report." }, { status: 400 });
  const raw = body as Record<string, unknown>;
  const report = raw.report && typeof raw.report === "object" ? raw.report as Record<string, unknown> : null;
  const counts = report?.counts && typeof report.counts === "object" ? report.counts as Record<string, unknown> : null;
  const stats = report?.stats && typeof report.stats === "object" ? report.stats as Record<string, unknown> : null;
  const diagnostics = Array.isArray(report?.diagnostics) ? report.diagnostics : [];
  if (!counts || !stats || typeof report?.status !== "string") return NextResponse.json({ error: "Report schema is incomplete." }, { status: 400 });

  // Share only aggregate counters and rule codes. Never forward the level string, fingerprint,
  // level name, creator name, level ID, file name, or object placements.
  const safePayload = {
    status: String(report.status).slice(0, 16),
    objectCount: Number.isFinite(Number(stats.objects)) ? Math.max(0, Math.min(500_000, Math.floor(Number(stats.objects)))) : 0,
    issueCounts: diagnostics.slice(0, 100).map((item) => {
      const diagnostic = item && typeof item === "object" ? item as Record<string, unknown> : {};
      return {
        code: typeof diagnostic.code === "string" && /^GD\d{3}$/.test(diagnostic.code) ? diagnostic.code : "GD000",
        severity: diagnostic.severity === "error" || diagnostic.severity === "warning" ? diagnostic.severity : "note",
      };
    }),
  };

  try {
    const upstream = await fetch(new URL("/v1/report", relayUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${relayToken}` },
      body: JSON.stringify(safePayload),
      signal: AbortSignal.timeout(8_000),
      cache: "no-store",
    });
    const data = await upstream.json().catch(() => ({}));
    if (!upstream.ok) return NextResponse.json({ error: typeof data.error === "string" ? data.error : "Community relay rejected the report." }, { status: upstream.status });
    return NextResponse.json({ success: true, message: "Anonymous aggregate diagnostics were contributed." });
  } catch (error) {
    console.error("Community relay failed", error);
    return NextResponse.json({ error: "The community relay is temporarily unavailable." }, { status: 502 });
  }
}
