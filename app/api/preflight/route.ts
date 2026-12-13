import { NextRequest, NextResponse } from "next/server";
import { analyzeLevel, compareAnalyses, reportToMarkdown, reportToSarif, PreflightError } from "@/lib/preflight.mjs";
import { checkRateLimit, rateLimitResponse } from "@/lib/rateLimit";

export const runtime = "nodejs";
export const maxDuration = 30;

const MAX_BODY_BYTES = 12 * 1024 * 1024;

function asText(value: FormDataEntryValue | null): string {
  return typeof value === "string" ? value : "";
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const limit = checkRateLimit(request, "preflight", { windowMs: 60_000, max: 12 });
  if (!limit.ok) return rateLimitResponse(limit);

  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > MAX_BODY_BYTES) {
    return NextResponse.json({ error: "Request exceeds the 12 MB upload limit." }, { status: 413 });
  }

  try {
    const contentType = request.headers.get("content-type") || "";
    let input: string | Uint8Array;
    let filename = "pasted-level.txt";
    let baseline = "";
    let maxObjects = 80_000;

    if (contentType.includes("multipart/form-data")) {
      const form = await request.formData();
      const file = form.get("file");
      if (file instanceof File) {
        if (file.size > 10 * 1024 * 1024) {
          return NextResponse.json({ error: "File exceeds the 10 MB upload limit." }, { status: 413 });
        }
        input = new Uint8Array(await file.arrayBuffer());
        filename = file.name || filename;
      } else {
        input = asText(form.get("data"));
      }
      baseline = asText(form.get("baseline"));
      const configuredLimit = Number(asText(form.get("maxObjects")));
      if (Number.isInteger(configuredLimit) && configuredLimit > 0 && configuredLimit <= 500_000) maxObjects = configuredLimit;
    } else {
      let body: unknown;
      try { body = await request.json(); }
      catch { return NextResponse.json({ error: "Request body must be valid JSON or multipart form data." }, { status: 400 }); }
      if (!body || typeof body !== "object") return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
      const record = body as Record<string, unknown>;
      input = typeof record.data === "string" ? record.data : "";
      filename = typeof record.filename === "string" ? record.filename : filename;
      baseline = typeof record.baseline === "string" ? record.baseline : "";
      const configuredLimit = Number(record.maxObjects);
      if (Number.isInteger(configuredLimit) && configuredLimit > 0 && configuredLimit <= 500_000) maxObjects = configuredLimit;
    }

    if (typeof input === "string" && !input.trim()) {
      return NextResponse.json({ error: "Paste level data or choose a .gmd/.gdlvl file." }, { status: 400 });
    }

    const report = analyzeLevel(input, { filename, maxObjects });
    const comparison = baseline.trim()
      ? compareAnalyses(analyzeLevel(baseline, { filename: "baseline-level.txt", maxObjects }), report)
      : null;

    return NextResponse.json({
      success: true,
      report,
      comparison,
      markdown: reportToMarkdown(report, comparison),
      sarif: reportToSarif(report),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof PreflightError) {
      return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    }
    console.error("Preflight analysis failed", error);
    return NextResponse.json({ error: "The level could not be analysed due to an internal error." }, { status: 500 });
  }
}
