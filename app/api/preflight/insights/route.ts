import { NextResponse } from "next/server";

export const runtime = "nodejs";

export async function GET(): Promise<NextResponse> {
  const relayUrl = process.env.PREFLIGHT_RELAY_URL;
  if (!relayUrl) return NextResponse.json({ configured: false, reports: 0, issueTotals: [] }, { headers: { "Cache-Control": "no-store" } });
  try {
    const response = await fetch(new URL("/v1/insights", relayUrl), { signal: AbortSignal.timeout(5_000), cache: "no-store" });
    if (!response.ok) return NextResponse.json({ configured: false, reports: 0, issueTotals: [] }, { status: 200 });
    return NextResponse.json({ configured: true, ...(await response.json()) }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ configured: false, reports: 0, issueTotals: [] }, { headers: { "Cache-Control": "no-store" } });
  }
}
