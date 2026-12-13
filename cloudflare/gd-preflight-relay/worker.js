const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...headers } });
}

function cors(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return {};
  const allowed = String(env.ALLOWED_ORIGIN || "").split(",").map((value) => value.trim()).filter(Boolean);
  if (allowed.includes("*") || allowed.includes(origin)) {
    return {
      "Access-Control-Allow-Origin": allowed.includes("*") ? "*" : origin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    };
  }
  return null;
}

function bucketObjectCount(value) {
  if (value < 10_000) return "under_10k";
  if (value < 50_000) return "10k_50k";
  if (value < 100_000) return "50k_100k";
  return "100k_plus";
}

function validPayload(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (!["PASS", "REVIEW", "BLOCKED"].includes(value.status)) return false;
  if (!Number.isInteger(value.objectCount) || value.objectCount < 0 || value.objectCount > 500_000) return false;
  if (!Array.isArray(value.issueCounts) || value.issueCounts.length > 100) return false;
  return value.issueCounts.every((item) => item && typeof item === "object" && /^GD\d{3}$/.test(item.code) && ["error", "warning", "note"].includes(item.severity));
}

async function readInsights(env) {
  if (!env.INSIGHTS) return json({ error: "Insights storage is not configured." }, 503);
  const [total, issueRows, buckets] = await Promise.all([
    env.INSIGHTS.prepare("SELECT total FROM aggregate_reports WHERE id = 1").first(),
    env.INSIGHTS.prepare("SELECT code, occurrences FROM issue_totals ORDER BY occurrences DESC, code ASC LIMIT 20").all(),
    env.INSIGHTS.prepare("SELECT bucket, reports FROM object_buckets ORDER BY CASE bucket WHEN 'under_10k' THEN 1 WHEN '10k_50k' THEN 2 WHEN '50k_100k' THEN 3 ELSE 4 END").all(),
  ]);
  return json({
    reports: Number(total?.total || 0),
    issueTotals: (issueRows?.results || []).map((row) => ({ code: row.code, occurrences: Number(row.occurrences) })),
    objectBuckets: (buckets?.results || []).map((row) => ({ bucket: row.bucket, reports: Number(row.reports) })),
  });
}

async function recordReport(request, env) {
  if (!env.REPORT_TOKEN || env.REPORT_TOKEN === "SET_ME_IN_CLOUDFLARE") {
    return json({ error: "The report token has not been configured by the site owner." }, 503);
  }
  if (request.headers.get("Authorization") !== "Bearer " + env.REPORT_TOKEN) {
    return json({ error: "Unauthorized." }, 401);
  }
  if (!env.INSIGHTS) return json({ error: "Insights storage is not configured." }, 503);
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > 24_000) return json({ error: "Report payload is too large." }, 413);

  let payload;
  try { payload = await request.json(); }
  catch { return json({ error: "Invalid JSON." }, 400); }
  if (!validPayload(payload)) return json({ error: "Invalid aggregate report schema." }, 400);

  const now = new Date().toISOString();
  const statements = [
    env.INSIGHTS.prepare("UPDATE aggregate_reports SET total = total + 1, updated_at = ? WHERE id = 1").bind(now),
    env.INSIGHTS.prepare("INSERT INTO report_status (status, reports, updated_at) VALUES (?, 1, ?) ON CONFLICT(status) DO UPDATE SET reports = reports + 1, updated_at = excluded.updated_at").bind(payload.status, now),
    env.INSIGHTS.prepare("INSERT INTO object_buckets (bucket, reports, updated_at) VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET reports = reports + 1, updated_at = excluded.updated_at").bind(bucketObjectCount(payload.objectCount), now),
  ];
  const distinctIssues = new Map();
  for (const issue of payload.issueCounts) {
    const existing = distinctIssues.get(issue.code);
    if (!existing || (issue.severity === "error" && existing.severity !== "error")) distinctIssues.set(issue.code, issue);
  }
  for (const issue of distinctIssues.values()) {
    statements.push(env.INSIGHTS.prepare("INSERT INTO issue_totals (code, severity, occurrences, last_seen) VALUES (?, ?, 1, ?) ON CONFLICT(code) DO UPDATE SET severity = CASE WHEN excluded.severity = 'error' THEN 'error' ELSE issue_totals.severity END, occurrences = occurrences + 1, last_seen = excluded.last_seen").bind(issue.code, issue.severity, now));
  }

  try {
    await env.INSIGHTS.batch(statements);
  } catch {
    return json({ error: "The aggregate counters could not be saved." }, 502);
  }

  let discord = "not_configured";
  if (env.DISCORD_WEBHOOK_URL) {
    try {
      const summary = "GDEX Preflight contribution received\nStatus: " + payload.status + "\nObject-count band: " + bucketObjectCount(payload.objectCount) + "\nDiagnostic codes: " + ([...distinctIssues.keys()].slice(0, 12).join(", ") || "none");
      const response = await fetch(env.DISCORD_WEBHOOK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: summary, allowed_mentions: { parse: [] } }),
      });
      discord = response.ok ? "sent" : "failed";
    } catch {
      discord = "failed";
    }
  }
  return json({ success: true, recorded: true, discord }, 201);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const corsHeaders = cors(request, env);
    if (corsHeaders === null) return json({ error: "Origin not allowed." }, 403);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders || {} });

    try {
      if (request.method === "GET" && url.pathname === "/health") {
        return json({ service: "gd-preflight-relay", status: "ok", storageConfigured: Boolean(env.INSIGHTS), reportingConfigured: Boolean(env.REPORT_TOKEN && env.REPORT_TOKEN !== "SET_ME_IN_CLOUDFLARE") }, 200, corsHeaders || {});
      }
      if (request.method === "GET" && url.pathname === "/v1/insights") {
        const response = await readInsights(env);
        const headers = new Headers(response.headers);
        for (const [key, value] of Object.entries(corsHeaders || {})) headers.set(key, value);
        return new Response(response.body, { status: response.status, headers });
      }
      if (request.method === "POST" && url.pathname === "/v1/report") {
        const response = await recordReport(request, env);
        const headers = new Headers(response.headers);
        for (const [key, value] of Object.entries(corsHeaders || {})) headers.set(key, value);
        return new Response(response.body, { status: response.status, headers });
      }
      return json({ error: "Not found." }, 404, corsHeaders || {});
    } catch {
      return json({ error: "Unexpected relay error." }, 500, corsHeaders || {});
    }
  },
};
