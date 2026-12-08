// Minglevocs TURN credentials.
// Issues short-lived Cloudflare TURN credentials so phones on different
// networks (e.g. mobile data) can still connect. The Cloudflare API token
// stays here as a secret and never reaches the browser.
//
// Secrets: CF_TURN_KEY_ID, CF_TURN_API_TOKEN
// Optional: MV_ALLOWED_ORIGINS (comma-separated)

import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const DEFAULT_ORIGINS = ["https://vjitintech.github.io", "http://localhost:8080"];
const allowed = (Deno.env.get("MV_ALLOWED_ORIGINS") ?? DEFAULT_ORIGINS.join(","))
  .split(",").map((s) => s.trim()).filter(Boolean);

const TTL_SECONDS = 6 * 60 * 60;

// Best-effort per-instance rate limit to slow down credential farming.
const hits = new Map<string, { n: number; t: number }>();
function limited(ip: string): boolean {
  const now = Date.now();
  const h = hits.get(ip);
  if (!h || now - h.t > 60_000) {
    hits.set(ip, { n: 1, t: now });
    if (hits.size > 5000) hits.clear();
    return false;
  }
  h.n++;
  return h.n > 30;
}

function json(body: unknown, status: number, cors: Record<string, string>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

Deno.serve(async (req: Request) => {
  const origin = req.headers.get("origin") ?? "";
  const ok = allowed.includes(origin);
  const cors: Record<string, string> = {
    "Access-Control-Allow-Origin": ok ? origin : allowed[0],
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "content-type",
    "Vary": "Origin",
  };
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (!ok) return json({ error: "origin not allowed" }, 403, cors);

  const ip = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
  if (limited(ip)) return json({ error: "slow down" }, 429, cors);

  const keyId = Deno.env.get("CF_TURN_KEY_ID");
  const token = Deno.env.get("CF_TURN_API_TOKEN");
  if (!keyId || !token) return json({ iceServers: [], turn: false, reason: "not configured" }, 200, cors);

  try {
    const r = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ttl: TTL_SECONDS }),
      },
    );
    if (!r.ok) {
      console.error("cloudflare turn error", r.status, await r.text());
      return json({ iceServers: [], turn: false, reason: "upstream" }, 200, cors);
    }
    const data = await r.json();
    const list = Array.isArray(data.iceServers) ? data.iceServers : [data.iceServers];
    // Browsers refuse port 53; drop any such URL defensively.
    const iceServers = list
      .map((s: { urls: string | string[]; username?: string; credential?: string }) => ({
        ...s,
        urls: (Array.isArray(s.urls) ? s.urls : [s.urls]).filter((u) => !/:53(\?|$)/.test(u)),
      }))
      .filter((s: { urls: string[] }) => s.urls.length);
    return json({ iceServers, turn: true, ttl: TTL_SECONDS }, 200, cors);
  } catch (e) {
    console.error("turn fetch failed", e);
    return json({ iceServers: [], turn: false, reason: "error" }, 200, cors);
  }
});
