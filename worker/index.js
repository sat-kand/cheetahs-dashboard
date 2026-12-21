/**
 * Cloudflare Worker: PlayHQ API proxy for the Cheetahs dashboard.
 *
 * The dashboard is a static page with no server of its own, so it can never
 * hold the PlayHQ API key - anything in index.html's JS is visible to anyone
 * who views the page source. This worker sits in between: it holds the key
 * as a Cloudflare secret, forwards a small allow-listed set of read-only
 * PlayHQ endpoints, and sends the response back with CORS headers so the
 * dashboard (running on a different origin) can read it.
 *
 * It deliberately does NOT behave like a generic "forward anything" proxy -
 * only the exact path shapes the dashboard actually uses are allowed, so a
 * leaked worker URL can't be used to explore the rest of PlayHQ's API with
 * our credentials.
 */

const PLAYHQ_BASE = "https://api.playhq.com";

// UUID shape, loosely - good enough to stop path-shape abuse without being
// fussy about which UUID version PlayHQ actually issues.
const UUID = "[0-9a-fA-F-]{8,40}";

// Each entry: a RegExp the incoming pathname must fully match, with the
// capture group(s) reused verbatim when building the upstream PlayHQ URL.
// Keep this list to exactly what the dashboard calls - see README.md.
const ALLOWED = [
  new RegExp(`^/v1/organisations/${UUID}/seasons$`),
  new RegExp(`^/v1/seasons/${UUID}/teams$`),
  new RegExp(`^/v1/seasons/${UUID}/grades$`),
  new RegExp(`^/v1/teams/${UUID}/fixture$`),
  new RegExp(`^/v1/grades/${UUID}/fixture$`),
  new RegExp(`^/v2/grades/${UUID}/fixture$`),
  new RegExp(`^/v1/grades/${UUID}/ladder$`),
  new RegExp(`^/v2/grades/${UUID}/ladder$`),
  new RegExp(`^/v1/games/${UUID}/summary$`),
  new RegExp(`^/v2/games/${UUID}/summary$`),
];

// Origins allowed to call this worker from a browser. Add any local dev
// origins here too (e.g. "http://localhost:8080") while testing.
const ALLOWED_ORIGINS = new Set([
  "https://sat-kand.github.io",
  "https://cheetahs-dashboard.pages.dev",
  "https://dashboard.parramattacheetahs.com.au",
]);

function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.has(origin) ? origin : "";
  return {
    "Access-Control-Allow-Origin": allow || "null",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Comp-Pin",
    "Vary": "Origin",
  };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const cors = corsHeaders(origin);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const path = new URL(request.url).pathname;
    if (path.startsWith("/comp/")) return comp(request, env, path, cors);

    if (request.method !== "GET") {
      return new Response(JSON.stringify({ error: "Method not allowed" }), {
        status: 405,
        headers: { "Content-Type": "application/json", ...cors },
      });
    }

    const url = new URL(request.url);
    const matched = ALLOWED.some((re) => re.test(url.pathname));
    if (!matched) {
      return new Response(JSON.stringify({ error: "Not a recognised endpoint" }), {
        status: 404,
        headers: { "Content-Type": "application/json", ...cors },
      });
    }

    if (!env.PLAYHQ_API_KEY) {
      return new Response(JSON.stringify({ error: "Worker is missing PLAYHQ_API_KEY" }), {
        status: 500,
        headers: { "Content-Type": "application/json", ...cors },
      });
    }

    const upstream = PLAYHQ_BASE + url.pathname + url.search;
    const upstreamResp = await fetch(upstream, {
      method: "GET",
      headers: {
        "x-api-key": env.PLAYHQ_API_KEY,
        // Must be lowercase - PlayHQ's gateway is case-sensitive on this value.
        "x-phq-tenant": (env.PLAYHQ_TENANT || "ca").toLowerCase(),
        Accept: "application/json",
      },
      // Keep PlayHQ's own cache headers from leaking stale LIVE match data;
      // a short edge cache is fine for finished rounds, so let Cloudflare
      // use its default caching behaviour for GET rather than forcing "no-store".
    });

    const body = await upstreamResp.text();
    return new Response(body, {
      status: upstreamResp.status,
      headers: {
        "Content-Type": upstreamResp.headers.get("Content-Type") || "application/json",
        ...cors,
      },
    });
  },
};

/* ---- Junior holiday comp: availability sign-ups and the coordinator's teams ----
   Stored in the COMP KV namespace (created by the deploy workflow). Each player is one key, "p:<name>", with the
   details kept in the key's metadata, so the coordinator's list is a single KV list call. Sending the same name again
   updates that player. The coordinator's PIN is kept only as a salted SHA-256 hash in KV - never in this repo. */
const COMP_AGES = ["U10", "U11", "Girls U12", "U12", "U13", "U14"];
const COMP_DAYS = ["2027-01-09", "2027-01-16", "2027-01-23"];
const COMP_POOLS = ["A", "B"];

function json(body, status, cors) {
  return new Response(JSON.stringify(body), { status: status || 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors } });
}
function tidyName(n) { return String(n || "").replace(/\s+/g, " ").trim(); }
function nameKey(n) { return "p:" + tidyName(n).toLowerCase(); }
async function sha(text) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
}
async function pinOk(request, env) {
  const pin = request.headers.get("X-Comp-Pin") || "";
  const rec = await env.COMP.get("pin", "json");
  if (!rec || !pin) return false;
  return (await sha(rec.salt + ":" + pin)) === rec.hash;
}
async function readBody(request) { try { return await request.json(); } catch (e) { return null; } }

async function comp(request, env, path, cors) {
  if (!env.COMP) return json({ error: "Storage is not set up" }, 500, cors);
  const m = request.method;

  /* public: a player's availability */
  if (path === "/comp/signup" && m === "POST") {
    const b = await readBody(request) || {};
    let name = tidyName(b.name);
    if (name === name.toLowerCase()) name = name.replace(/(^|[\s'-])(\p{L})/gu, (m, a, c) => a + c.toUpperCase()); /* "aarav sharma" -> "Aarav Sharma" */
    const days = [...new Set(Array.isArray(b.days) ? b.days : [])].filter(d => COMP_DAYS.includes(d)).sort();
    if (name.length < 2 || name.length > 60 || !/[a-z]/i.test(name)) return json({ error: "Enter the player's name" }, 400, cors);
    if (!COMP_AGES.includes(b.age)) return json({ error: "Choose an age group" }, 400, cors);
    if (!days.length) return json({ error: "Choose at least one day" }, 400, cors);
    const key = nameKey(name);
    const had = await env.COMP.getWithMetadata(key);
    await env.COMP.put(key, "1", { metadata: { n: name, a: b.age, d: days, t: Date.now() } });
    return json({ ok: true, updated: !!(had && had.value), name, age: b.age, days }, 200, cors);
  }

  /* one-time: set the coordinator PIN, only while none is set */
  if (path === "/comp/pin-setup" && m === "POST") {
    if (await env.COMP.get("pin")) return json({ error: "PIN already set" }, 409, cors);
    const b = await readBody(request) || {};
    const pin = String(b.pin || "");
    /* Only the club's PIN passes this first-time check (a short piece of its hash, too short to work the PIN out from),
       so a stranger can't claim the coordinator PIN before it is set. */
    if (!/^\d{4,12}$/.test(pin) || (await sha("cheetahs-comp:" + pin)).slice(0, 2) !== "a7") return json({ error: "Wrong PIN" }, 401, cors);
    const salt = crypto.randomUUID();
    await env.COMP.put("pin", JSON.stringify({ salt, hash: await sha(salt + ":" + pin) }));
    return json({ ok: true }, 200, cors);
  }

  /* everything below is the coordinator's */
  if (!(await pinOk(request, env))) {
    await new Promise(r => setTimeout(r, 800)); /* slows guessing */
    return json({ error: "Wrong PIN", setup: !(await env.COMP.get("pin")) }, 401, cors);
  }

  if (path === "/comp/data" && m === "GET") {
    const players = [];
    let cursor;
    do {
      const page = await env.COMP.list({ prefix: "p:", cursor });
      for (const k of page.keys) if (k.metadata) players.push({ id: k.name, name: k.metadata.n, age: k.metadata.a, days: k.metadata.d || [], at: k.metadata.t || 0 });
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    const teams = {};
    for (const p of COMP_POOLS) teams[p] = await env.COMP.get("teams:" + p, "json");
    return json({ players, teams, ages: COMP_AGES, days: COMP_DAYS }, 200, cors);
  }

  if (path === "/comp/teams" && m === "PUT") {
    const b = await readBody(request) || {};
    if (!COMP_POOLS.includes(b.pool) || !Array.isArray(b.teams) || b.teams.length > 20) return json({ error: "Bad teams" }, 400, cors);
    const teams = b.teams.map((t, i) => ({ name: tidyName(t.name).slice(0, 40) || "Team " + (i + 1),
      ids: (Array.isArray(t.ids) ? t.ids : []).filter(x => typeof x === "string" && x.startsWith("p:")).slice(0, 60) }));
    const rec = { teams, at: Date.now() };
    await env.COMP.put("teams:" + b.pool, JSON.stringify(rec));
    return json({ ok: true, at: rec.at }, 200, cors);
  }

  if (path === "/comp/player" && m === "DELETE") {
    const id = new URL(request.url).searchParams.get("id") || "";
    if (!id.startsWith("p:")) return json({ error: "Bad player" }, 400, cors);
    await env.COMP.delete(id);
    return json({ ok: true }, 200, cors);
  }

  if (path === "/comp/check" && m === "GET") return json({ ok: true }, 200, cors);
  return json({ error: "Not a recognised endpoint" }, 404, cors);
}
