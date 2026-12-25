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
check(JSON.stringify(names) === JSON.stringify(["check_dial_in", "fix_cup", "get_coffee_context", "get_proposal_status", "plan_dial_in", "propose_bean", "propose_brew", "search_brews"]), "tools listed", names);
const ann = Object.fromEntries(list.body.result.tools.map((t) => [t.name, t.annotations || {}]));
check(ann.search_brews.readOnlyHint === true && ann.fix_cup.readOnlyHint === true && ann.check_dial_in.readOnlyHint === true && ann.plan_dial_in.readOnlyHint === false && ann.get_coffee_context.readOnlyHint === true && ann.propose_brew.readOnlyHint === false && ann.propose_bean.destructiveHint === false, "tools carry read/write hints for ChatGPT", ann);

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

// --- fix a cup from how it tastes
const upload = (brews) => j("/app/context", { method: "PUT", headers: dev, body: JSON.stringify({ ...snapshot, brews }) });
const at = (hoursAgo) => new Date(Date.now() - hoursAgo * 3600000).toISOString();
const V60 = { bean: "Test Ethiopia Washed", method: "Test V60", grinder: "Test Grinder SSP MP" };
const base = { ...V60, grind_size: "5.4", dose_g: 15, water_ml: 250, temperature_c: 94 };
const fix = async (taste, more = {}) => (await call("fix_cup", { taste, bean: "ethiopia", ...more })).structuredContent;
await upload([
  { ...base, date: at(30), rating: 3 },
  { ...base, date: at(2), grind_size: "5.2", rating: 4 },
  { ...base, date: at(1), bean: "Other bean", rating: 1 },
]);
const sour = await fix(["sour", "thin"]);
check(sour.cup.grind_size === "5.2" && sour.change_next.setting === "grind" && sour.change_next.direction === "finer" && sour.change_next.keep_the_same.join() === "dose,temperature,ratio,pours", "sour and thin: one change, finer", sour);
check(sour.last_change.result === "better" && sour.last_change.rating_change === 1 && sour.last_change.clear_test && sour.last_change.changed[0].from === "5.4", "fix_cup compares with the previous cup of the same bean", sour.last_change);
const bitterThin = await fix(["bitter", "thin"]);
check(bitterThin.change_next.setting === "ratio" && bitterThin.change_next.to === "1:15.7" && bitterThin.change_next.water_ml === 235, "bitter and thin: less water, same dose", bitterThin.change_next);
const sourStrong = await fix(["sour", "strong"]);
check(sourStrong.change_next.direction === "more water", "sour and strong: more water", sourStrong.change_next);
check((await fix(["sour", "bitter"])).change_next.confidence === "low", "sour and bitter together is low confidence");
const impossible = await call("fix_cup", { taste: ["thin", "strong"] });
check(impossible.isError === true && /both thin and strong/.test(impossible.content[0].text), "thin and strong together is questioned");
check((await call("fix_cup", { taste: [] })).isError === true && (await call("fix_cup", { taste: ["yummy"] })).isError === true, "fix_cup needs known taste words");
check((await call("fix_cup", { taste: ["sour"], bean: "no such bean" })).isError === true, "fix_cup says when no brew matches");
check((await call("fix_cup", { taste: ["sour"], cup: { grind_size: "5" } })).isError === true, "fix_cup with cup needs the bean");
const unsaved = await fix(["bitter"], { cup: { ...Object.fromEntries(["dose_g", "water_ml", "temperature_c"].map((k) => [k, base[k]])), grind_size: "5.0", rating: 2 } });
check(unsaved.cup.source === "from the chat" && unsaved.previous_brew.grind_size === "5.2" && unsaved.last_change.result === "worse" && unsaved.change_next.direction === "coarser", "a cup not saved yet is compared with the last logged one", unsaved);
await upload([{ ...base, date: at(5), rating: 4 }, { ...base, date: at(2), grind_size: "5.2", rating: 2 }]);
const switched = await fix(["sour"]);
check(switched.change_next.setting === "temperature" && switched.change_next.to === 96 && /finer/.test(switched.change_next.skipped), "a change that just rated worse isn't repeated", switched.change_next);
await upload([{ ...base, date: at(5), temperature_c: 99, rating: 4 }, { ...base, date: at(2), temperature_c: 99, grind_size: "5.2", rating: 2 }]);
const stuck = await fix(["sour"]);
check(stuck.change_next.setting === null && /go back/.test(stuck.change_next.why), "out of options: go back to the better cup", stuck.change_next);
await upload([{ ...V60, date: at(2) }]);
const bare = await fix(["bitter"]);
check(bare.change_next.direction === "coarser" && bare.last_change === null, "works for a brew logged without settings", bare);

// --- tea
const GAIWAN = { bean: "Test Dong Ding", method: "Test Gaiwan" };
const session = { ...GAIWAN, dose_g: 6, water_ml: 300, temperature_c: 95, brew_time_s: 100 };
const uploadTea = (brews) => j("/app/context", { method: "PUT", headers: dev, body: JSON.stringify({ ...snapshot, teas: [{ name: "Test Dong Ding", tea_type: "OOLONG" }], tea_brews: brews }) });
const decode = (link) => {
  const q = new URLSearchParams(link.split("?")[1]);
  const all = [...q.keys()].filter((k) => k.startsWith("shareBrew")).map((_, i) => q.get("shareBrew" + i)).join("");
  return JSON.parse(gunzipSync(Buffer.from(all, "base64url")).toString("utf8"));
};
const steeps = [{ steep_s: 10, water_g: 100, temperature_c: 95, note: "rinse, discarded" }, { steep_s: 25, water_g: 100 }, { steep_s: 65 }];
const tea = await call("propose_bean", { idempotency_key: "tea-key-0001", bean: { name: "Test Dong Ding", tea_type: "OOLONG" }, recipe: { method: "Test Gaiwan", dose_g: 6, water_ml: 300, temperature_c: 95, infusions: steeps, target_brew_time_s: 100 } });
const teaEnv = decode(tea.structuredContent.tap_link);
check(teaEnv.bean.teaType === "OOLONG" && teaEnv.bean.note.includes("Steeps: 1) 10 s, 100 g, 95 °C (rinse, discarded); 2) 25 s, 100 g; 3) 65 s") && !/Grind|Pours/.test(teaEnv.bean.note), "tea proposal carries its type and steeps", teaEnv.bean);
check(!("teaType" in beanEnv.bean), "coffee proposal has no tea type");
check((await call("propose_bean", { idempotency_key: "tea-key-0002", bean: { name: "X", tea_type: "ROOIBOS" } })).isError === true, "unknown tea type refused");
const teaBrew = await call("propose_brew", { idempotency_key: "tea-key-0003", brew: { method: "Test Gaiwan", bean_name: "Test Dong Ding", dose_g: 6, water_ml: 300, temperature_c: 95, brew_time_s: 100, brewer_type: "GAIWAN", infusions: steeps } });
const teaBrewEnv = decode(teaBrew.structuredContent.tap_link);
check(teaBrewEnv.brew.preparationType === "GAIWAN" && /Steeps: 1\)/.test(teaBrewEnv.brew.note) && !("grinderName" in teaBrewEnv.brew) && teaBrewEnv.imported.params.infusions.length === 3, "tea brew carries brewer type and steeps, no grinder", teaBrewEnv);
await uploadTea([{ ...session, date: at(5), rating: 4 }, { ...session, date: at(2), brew_time_s: 130, rating: 3 }]);
const oolongs = (await call("search_brews", { drink: "tea", coffee: "oolong" })).structuredContent;
check(oolongs.matches === 2 && oolongs.history_size === 2 && oolongs.drink === "tea", "search_brews finds teas by type", oolongs);
const coffeeOnly = (await call("search_brews", {})).structuredContent;
check(coffeeOnly.history_size === 5 && !coffeeOnly.brews.some((b) => b.bean === "Test Dong Ding"), "search_brews never mixes tea into coffee", coffeeOnly);
const teaCtx = (await call("get_coffee_context", { recent_brews: 1 })).structuredContent;
check(teaCtx.brews.length === 1 && teaCtx.tea_brews.length === 1 && teaCtx.teas.length === 1 && teaCtx.beans.length === 1, "context lists teas and tea brews apart from coffee", teaCtx);
const teaFix = async (taste, more = {}) => (await call("fix_cup", { taste, bean: "dong ding", ...more })).structuredContent;
const bitterTea = await teaFix(["bitter"]);
check(bitterTea.change_next.setting === "steep time" && bitterTea.change_next.to === 104 && bitterTea.change_next.if_that_fails === "cooler" && bitterTea.last_change.clear_test && bitterTea.last_change.result === "worse", "bitter tea: shorter steeps, compared with last session", bitterTea);
const flatTea = await teaFix(["flat"]);
check(flatTea.change_next.setting === "temperature" && flatTea.change_next.to === 100 && /longer/.test(flatTea.change_next.skipped), "tea: a longer steep that rated worse isn't repeated", flatTea.change_next);
const words = JSON.stringify([bitterTea, flatTea, await teaFix(["thin"]), await teaFix(["sour", "bitter"]), await teaFix(["strong"])]);
check(!/grind|coarser|finer|grounds|coffee|beans/i.test(words), "tea advice never mentions grinding or coffee", words.match(/.{30}(grind|coarser|finer|grounds|coffee|beans).{30}/i));
const newTea = (await call("fix_cup", { taste: ["dry"], bean: "Unsaved Sencha", cup: { tea: true, dose_g: 5, water_ml: 200, temperature_c: 80, brew_time_s: 90 } })).structuredContent;
check(newTea.change_next.direction === "shorter" && newTea.change_next.to === 72, "a tea not in the app yet still gets tea advice", newTea.change_next);
const teaPlan = await call("plan_dial_in", { ...GAIWAN, grinder: "none", brews: [1, 2, 3].map((n) => ({ grind_size: String(n), temperature_c: 94, dose_g: 15, water_ml: 250 })) });
check(teaPlan.isError === true && /for coffee/.test(teaPlan.content[0].text), "dial-in plans refuse tea");

// --- dial in a new bag
const step = (o = {}) => ({ grind_size: "5.4", temperature_c: 94, dose_g: 15, water_ml: 250, ...o });
const plan = [step({ why: "baseline" }), step({ grind_size: "5.2" }), step({ grind_size: "5.2", temperature_c: 96 })];
check((await call("check_dial_in", {})).isError === true, "no plan yet is explained");
check((await call("plan_dial_in", { ...V60, brews: plan.slice(0, 2) })).isError === true, "a plan needs at least 3 brews");
const twoAtOnce = await call("plan_dial_in", { ...V60, brews: [step(), step({ grind_size: "5.2", temperature_c: 96 }), step({ water_ml: 235 })] });
check(twoAtOnce.isError === true && /brews\[1\]: changes more than one/.test(twoAtOnce.content[0].text) && !/brews\[2\]/.test(twoAtOnce.content[0].text), "two changes at once refused", twoAtOnce);
const twin = await call("plan_dial_in", { ...V60, brews: [step(), step({ temperature_c: 94.4 }), step({ dose_g: 16, water_ml: 267 })] });
check(twin.isError === true && /brews\[1\]: too close/.test(twin.content[0].text) && /brews\[2\]\.dose_g/.test(twin.content[0].text), "near-identical brews and dose changes refused", twin);
const saved = (await call("plan_dial_in", { ...V60, brews: plan })).structuredContent;
check(saved.saved && !saved.revised && saved.brews[2].changes.setting === "temperature" && saved.brews[2].changes.compared_with_brew === 2, "plan saved with what each brew changes", saved);
await upload([]);
const d0 = (await call("check_dial_in", {})).structuredContent;
check(d0.next_brew.brew === 1 && d0.finished === false && d0.winner.status === "not enough ratings", "a new plan starts with brew 1", d0);
await upload([
  { ...base, date: at(100), rating: 5 }, // before the plan
  { ...base, date: at(3), dose_g: 15.1, rating: 3 },
  { ...base, date: at(2), grind_size: "5.20", rating: 4 },
  { ...base, date: at(1), method: "Test Orea", rating: 5 },
  { ...V60, date: at(0.5), grind_size: "5.2", rating: 5 }, // temperature not logged: could be 2 or 3
]);
const d1 = (await call("check_dial_in", { bean: "ETHIOPIA" })).structuredContent;
check(d1.brews[0].logged.length === 1 && d1.brews[0].average_rating === 3 && d1.brews[1].logged.length === 1, "logged brews land on their planned brew", d1.brews);
check(d1.next_brew.brew === 3 && d1.winner.status === "leading so far" && d1.winner.brews.join() === "2", "next brew and leader", d1);
check(d1.other_brews_of_this_bean.length === 2 && /differ/.test(d1.other_brews_of_this_bean[0].reason) && /2 or 3/.test(d1.other_brews_of_this_bean[1].reason), "off-plan and unclear brews are listed apart", d1.other_brews_of_this_bean);
const finished = [{ ...base, date: at(3), rating: 3 }, { ...base, date: at(2), grind_size: "5.2", rating: 4 }, { ...base, date: at(1), grind_size: "5.2", temperature_c: 96, rating: 5 }];
await upload(finished);
const d2 = (await call("check_dial_in", {})).structuredContent;
check(d2.finished && d2.next_brew === null && d2.winner.status === "winner" && d2.winner.brews.join() === "3", "finished plan names the winner", d2);
await upload(finished.map((b) => ({ ...b, rating: 4 })));
check((await call("check_dial_in", {})).structuredContent.winner.status === "tie", "equal ratings are a tie");
const revised = (await call("plan_dial_in", { ...V60, bean: "test ethiopia washed", brews: [plan[0], plan[1], step({ grind_size: "5.2", water_ml: 235 })] })).structuredContent;
const d3 = (await call("check_dial_in", {})).structuredContent;
check(revised.revised && revised.counts_brews_from === saved.counts_brews_from && d3.brews[1].logged.length === 1 && d3.next_brew.brew === 3, "a revised plan keeps the brews already made", d3);
await call("plan_dial_in", { ...V60, brews: plan, count_from: new Date(Date.now() + 86400000).toISOString().slice(0, 10) });
check((await call("check_dial_in", {})).structuredContent.next_brew.brew === 1, "count_from starts over for a new bag");
const inbox3 = await j("/app/inbox", { headers: dev });
check(inbox3.body.proposals.map((p) => p.kind).join() === "bean,bean,brew", "dial-in plans never enter the phone's inbox");

// --- sign out AI apps
const signout = await j("/app/ai-access", { method: "DELETE", headers: dev });
check(signout.status === 200, "sign out all AI apps");
const after = await rpc("tools/list", {});
check(after.status === 401, "old access token no longer works");

console.log(`\n${passed} checks passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
