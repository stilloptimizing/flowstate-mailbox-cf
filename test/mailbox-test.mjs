// End-to-end checks against a LOCAL Flow State mailbox (`npx wrangler dev --local`), made-up data only.
// Usage: node test/mailbox-test.mjs [http://127.0.0.1:8787]
import { createHash, randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { writeFileSync } from "node:fs";

const BASE = process.argv[2] || "http://127.0.0.1:8787";
const OWNER = process.env.OWNER_CODE || "local-owner-code-0123456789";
let passed = 0;
let failed = 0;
const check = (ok, label, extra) => {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${!ok && extra !== undefined ? " -> " + JSON.stringify(extra).slice(0, 400) : ""}`);
};
const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function j(path, opts = {}) {
  const res = await fetch(BASE + path, opts);
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body, headers: res.headers };
}

// --- OAuth sign-in like an AI app
const redirect = "https://claude.ai/api/mcp/auth_callback";
const reg = await j("/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [redirect] }) });
check(reg.status === 201, "register client", reg.body);
const clientId = reg.body.client_id;
const verifier = b64url(randomBytes(32));
const challenge = b64url(createHash("sha256").update(verifier).digest());
const q = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s1" });
const form = await fetch(BASE + "/authorize?" + q);
check(form.status === 200 && (await form.text()).includes("Flow State"), "approval page names Flow State");
const wrong = await fetch(BASE + "/authorize", { method: "POST", body: new URLSearchParams({ ...Object.fromEntries(q), owner_code: "nope-nope-nope", decision: "allow" }), redirect: "manual" });
check(wrong.status === 401, "wrong owner code refused");
const ok = await fetch(BASE + "/authorize", { method: "POST", body: new URLSearchParams({ ...Object.fromEntries(q), owner_code: OWNER, decision: "allow" }), redirect: "manual" });
const loc = new URL(ok.headers.get("location"));
check(ok.status === 302 && loc.searchParams.get("state") === "s1", "authorize redirects with code");
const tok = await j("/token", { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code: loc.searchParams.get("code"), client_id: clientId, redirect_uri: redirect, code_verifier: verifier }) });
check(tok.status === 200 && tok.body.access_token, "token issued", tok.body);
const auth = { Authorization: "Bearer " + tok.body.access_token, "Content-Type": "application/json" };

let rpcId = 0;
const rpc = (method, params) => j("/mcp", { method: "POST", headers: auth, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
const call = async (name, args) => (await rpc("tools/call", { name, arguments: args })).body.result;

const noAuth = await j("/mcp", { method: "POST", body: "{}" });
check(noAuth.status === 401 && (noAuth.headers.get("www-authenticate") || "").includes("resource_metadata"), "MCP without token asks for sign-in");
const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
check(init.body.result && init.body.result.serverInfo.name === "flowstate-mailbox", "initialize", init.body);
const list = await rpc("tools/list", {});
const names = list.body.result.tools.map((t) => t.name).sort();
check(JSON.stringify(names) === JSON.stringify(["get_coffee_context", "get_proposal_status", "propose_bean", "propose_brew", "search_brews"]), "tools listed", names);
const ann = Object.fromEntries(list.body.result.tools.map((t) => [t.name, t.annotations || {}]));
check(ann.search_brews.readOnlyHint === true && ann.get_coffee_context.readOnlyHint === true && ann.propose_brew.readOnlyHint === false && ann.propose_bean.destructiveHint === false, "tools carry read/write hints for ChatGPT", ann);

// --- context before pairing
const ctx0 = await call("get_coffee_context", {});
check(ctx0.isError === true && /pair/i.test(ctx0.content[0].text), "context missing explains pairing");

// --- phone pairs and uploads inventory
const pairBad = await j("/app/pair", { method: "POST", body: JSON.stringify({ owner_code: "wrong-wrong-wrong" }) });
check(pairBad.status === 401, "pairing with wrong code refused");
const pair = await j("/app/pair", { method: "POST", body: JSON.stringify({ owner_code: OWNER, device_name: "Test Pixel" }) });
check(pair.status === 201 && pair.body.device_token, "phone paired");
const dev = { Authorization: "Bearer " + pair.body.device_token, "Content-Type": "application/json" };
const snapshot = {
  app: "Flow State test",
  rating_scale: 5,
  beans: [{ name: "Test Ethiopia Washed", roaster: "Example Roasters", roastingDate: "2026-12-01", origins: [{ country: "Ethiopia", processing: "Washed" }] }],
  past_beans: [{ name: "Other bean", roaster: "Kenya Test Roasters", origins: [{ country: "Kenya", processing: "Natural" }] }],
  grinders: [{ name: "Test Grinder SSP MP" }],
  methods: [{ name: "Test V60", type: "V60" }],
  waters: [],
  brews: [
    { date: "2026-12-10T08:00:00Z", bean: "Test Ethiopia Washed", method: "Test V60", grinder: "Test Grinder SSP MP", grind_size: "5.2", rating: 4 },
    { date: "2026-12-09T08:00:00Z", bean: "Other bean", method: "Test V60", rating: 3 },
    { date: "2026-11-20T08:00:00Z", bean: "Test Ethiopia Washed", method: "Test Orea", grinder: "Test Grinder SSP MP", grind_size: "5.8", rating: 5, note: "Juicy, jasmine" },
    { date: "2026-11-18T08:00:00Z", bean: "Test Ethiopia Washed", method: "Test V60", grinder: "Other Grinder", grind_size: "22", rating: 2, note: "Bitter" },
    { date: "2026-11-15T08:00:00Z", bean: "Test Ethiopia Washed", method: "Test V60", grinder: "Test Grinder SSP MP", grind_size: "5.0" },
  ],
};
const put = await j("/app/context", { method: "PUT", headers: dev, body: JSON.stringify(snapshot) });
check(put.status === 200 && put.body.ok, "inventory uploaded");
const ctx1 = await call("get_coffee_context", { bean_name: "ethiopia" });
check(ctx1.structuredContent && ctx1.structuredContent.brews.length === 4 && ctx1.structuredContent.beans.length === 1, "context filtered by bean", ctx1);
const unknownSearch = await call("search_brews", { sort: "best" });
check(unknownSearch.isError === true && /rating, newest, oldest/.test(unknownSearch.content[0].text), "search_brews rejects unknown sort");
const best = (await call("search_brews", { bean: "ethiopia", sort: "rating" })).structuredContent;
check(best && best.history_size === 5 && best.matches === 4 && best.rated_matches === 3 && best.average_rating === 3.7, "search_brews counts and average", best);
check(best.brews.map((b) => b.rating ?? 0).join(",") === "5,4,2,0" && best.brews[0].grind_size === "5.8", "search_brews sorts best first", best.brews);
const filtered = (await call("search_brews", { bean: "ethiopia", grinder: "ssp", min_rating: 4, limit: 1 })).structuredContent;
check(filtered.matches === 2 && filtered.brews.length === 1 && filtered.brews[0].rating === 4, "search_brews filters grinder, rating and limit", filtered);
const kenya = (await call("search_brews", { coffee: "kenya" })).structuredContent;
check(kenya.matches === 1 && kenya.brews[0].bean === "Other bean", "search_brews finds similar coffees in finished bags", kenya);
const washed = (await call("search_brews", { coffee: "WASHED", min_rating: 4 })).structuredContent;
check(washed.matches === 2 && washed.brews.every((b) => b.bean === "Test Ethiopia Washed"), "search_brews coffee filter combines with rating", washed);
const dated = (await call("search_brews", { since: "2026-11-16", until: "2026-11-30", text: "JASMINE" })).structuredContent;
check(dated.matches === 1 && dated.brews[0].method === "Test Orea", "search_brews filters dates and note text", dated);
const oldest = (await call("search_brews", { sort: "oldest", limit: 1 })).structuredContent;
check(oldest.brews[0].date === "2026-11-15T08:00:00Z", "search_brews oldest first", oldest.brews);
const unpaired = await j("/app/inbox", { headers: { Authorization: "Bearer " + "x".repeat(43) } });
check(unpaired.status === 401, "app API needs device token");

// --- AI proposes a brew
const badBrew = await call("propose_brew", { idempotency_key: "brew-key-0001", brew: { method: "Test V60", water_ml: -3 } });
check(badBrew.isError === true && /brew_time_s/.test(badBrew.content[0].text) && /water_ml/.test(badBrew.content[0].text), "invalid brew rejected with reasons");
const brewArgs = {
  idempotency_key: "brew-key-0002",
  brew: {
    date: "2026-12-18T07:30:00-07:00",
    method: "Test V60",
    bean_name: "Test Ethiopia Washed",
    grinder: "Test Grinder SSP MP",
    grind_size: "5.4",
    dose_g: 15,
    water_ml: 250,
    temperature_c: 94,
    brew_time_s: 165,
    bloom_time_s: 45,
    rating: 4,
    pours: [
      { start_s: 0, water_g: 45, note: "bloom, swirl" },
      { start_s: 45, water_g: 105 },
      { start_s: 90, water_g: 100 },
    ],
    note: "Bright, peach, a bit thin",
  },
};
const brew = await call("propose_brew", brewArgs);
const out = brew.structuredContent;
check(out && /^[A-Z0-9]{6}$/.test(out.proposal_id) && out.status === "ready", "brew proposal saved", brew);
check(out.tap_link.startsWith("flowstate://ADD_BREW?len="), "tap link uses flowstate scheme");
const again = await call("propose_brew", brewArgs);
check(again.structuredContent.proposal_id === out.proposal_id && again.structuredContent.duplicate === true, "retry with same key is not duplicated");

// Decode the link exactly as Beanconqueror's decoder expects (docs/brew-import-api.md transport).
const params = new URLSearchParams(out.tap_link.split("?")[1]);
const chunks = [...params.keys()].filter((k) => /^shareBrew\d+$/.test(k));
const payload = chunks.map((_, i) => params.get("shareBrew" + i)).join("");
check(chunks.every((k) => params.get(k).length <= 400) && payload.length === Number(params.get("len")), "link chunks <= 400 chars and len matches");
check(/^[A-Za-z0-9_-]+$/.test(payload) && payload.length % 4 !== 1, "payload is unpadded base64url");
const env = JSON.parse(gunzipSync(Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64")).toString("utf8"));
check(env.v === 1 && env.brew.preparationMethod === "Test V60" && env.brew.waterIn.value === 250 && env.brew.doseIn.value === 15, "envelope core fields", env);
check(env.brew.ratio === 16.7 && env.brew.temperature === 94 && env.brew.bloomTime === 45 && env.brew.grindSize === "5.4" && env.brew.grinderName === "Test Grinder SSP MP", "envelope brew details", env.brew);
check(env.brew.date === "2026-12-18T14:30:00.000Z", "date normalised to UTC", env.brew.date);
check(/Pours: 0:00 45 g \(bloom, swirl\); 0:45 105 g; 1:30 100 g/.test(env.brew.note), "pours in note", env.brew.note);
check(env.bean && env.bean.name === "Test Ethiopia Washed" && env.imported.source === "flowstate-mailbox" && env.imported.schema === 1, "bean and provenance", env);

// --- AI proposes a bean
const beanOnly = await call("propose_bean", { idempotency_key: "bean-key-0001", bean: { name: "Bare name" } });
check(beanOnly.isError === true, "bean with name only refused");
const bean = await call("propose_bean", { idempotency_key: "bean-key-0002", bean: { name: "Test Kenya AA", roaster: "Example Roasters", origin: "Kenya", process: "Washed", roasting_date: "2026-12-05", aromatics: "blackcurrant, grapefruit" }, recipe: { method: "Test V60", grinder: "Test Grinder SSP MP", grind_size: "5.4", dose_g: 15, water_ml: 250, temperature_c: 95, bloom_time_s: 45, pours: [{ start_s: 0, water_g: 45, note: "bloom" }, { start_s: 45, water_g: 105 }, { start_s: 90, water_g: 100 }], target_brew_time_s: 180, why: "Dense washed Kenyan", confidence: "medium" } });
check(bean.structuredContent && bean.structuredContent.status === "ready", "bean proposal saved", bean);

if (process.env.DUMP_PAYLOADS) writeFileSync(process.env.DUMP_PAYLOADS, JSON.stringify({ brewLink: out.tap_link, beanLink: bean.structuredContent.tap_link }));

// --- phone reads inbox and decides
const inbox = await j("/app/inbox", { headers: dev });
check(inbox.status === 200 && inbox.body.proposals.length === 2 && inbox.body.proposals[0].kind === "brew" && inbox.body.proposals[1].kind === "bean", "inbox lists both, oldest first", inbox.body);
check(inbox.body.proposals[0].payload === payload, "inbox payload equals link payload");
const beanEnv = JSON.parse(gunzipSync(Buffer.from(inbox.body.proposals[1].payload.replace(/-/g, "+").replace(/_/g, "/"), "base64")).toString("utf8"));
const rnote = beanEnv.bean.note || "";
check(/^Recommended recipe \(\d{4}-\d{2}-\d{2}\): Test V60 15 g : 250 g \(1:16\.7\) 95 °C/.test(rnote) && rnote.includes("Grind: Test Grinder SSP MP @ 5.4") && rnote.includes("Pours: 0s 45 g (bloom), 45s 105 g, 90s 100 g") && rnote.includes("Target time: 3:00") && rnote.includes("Confidence: medium"), "recommended recipe saved in the bean's note", rnote);
const applied = await j(`/app/proposals/${out.proposal_id}`, { method: "POST", headers: dev, body: JSON.stringify({ status: "applied" }) });
check(applied.status === 200, "brew marked applied");
const twice = await j(`/app/proposals/${out.proposal_id}`, { method: "POST", headers: dev, body: JSON.stringify({ status: "dismissed" }) });
check(twice.status === 409, "applied proposal can't be dismissed");
const st = await call("get_proposal_status", { proposal_id: out.proposal_id.toLowerCase() });
check(st.structuredContent && st.structuredContent.status === "applied", "AI sees applied status");
const inbox2 = await j("/app/inbox", { headers: dev });
check(inbox2.body.proposals.length === 1, "applied proposal leaves inbox");

// --- sign out AI apps
const signout = await j("/app/ai-access", { method: "DELETE", headers: dev });
check(signout.status === 200, "sign out all AI apps");
const after = await rpc("tools/list", {});
check(after.status === 401, "old access token no longer works");

console.log(`\n${passed} checks passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
