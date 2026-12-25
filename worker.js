// FLOW STATE AI mailbox (UAX): a single-file Cloudflare Worker, no dependencies, no build step.
//
// Adapted from the ATLAS AI mailbox (stilloptimizing/ATLAS, mailbox/worker.js): same OAuth,
// owner code, device pairing and MCP transport; FLOW STATE tools instead of trip tools.
//
// What it does
// - /mcp: an MCP server (Streamable HTTP, JSON responses) that Claude and ChatGPT connect to.
//   Every call needs an OAuth access token issued by this Worker (DCR, PKCE S256, owner code).
// - Tools: read the coffee inventory the phone last uploaded, propose a brew to log, propose a
//   new bag of beans, check what happened to a proposal, suggest one change to a cup from how it
//   tasted, and keep the dial-in plan for a bag (plans live here, not in the app).
// - /app: a small JSON API for the Flow State phone app, locked by a device token from pairing.
//
// What it never does
// - It never writes to the app. Flow State decodes each proposal with Beanconqueror's own
//   validated brew-handoff decoder and asks before saving anything.
// - It never logs or returns secrets. Tokens and codes are stored only as SHA-256 hashes.
//
// Setup (Cloudflare): bind a D1 database as DB and add the secret OWNER_CODE (12+ characters).
// Proposals older than 30 days are deleted. The inventory snapshot is replaced on each upload.

const VERSION = "flowstate-mailbox-1.3.0";
const PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const DAY_MS = 86400000;
const RETENTION_MS = 30 * DAY_MS;
const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 30 * DAY_MS;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const MAX_FAILED_CODES = 5; // wrong owner codes per address per 15 minutes
const MAX_CLIENTS = 50;
const MAX_CONTEXT_BYTES = 1_500_000;
const MAX_PROPOSALS_PER_HOUR = 60;
const PLAN_RETENTION_MS = 180 * DAY_MS;
const PLAN_GRACE_MS = DAY_MS / 2; // a cup brewed earlier the same day still counts for a new plan
const SAME_TEMPERATURE_C = 0.5; // settings this close count as the same (scales and kettles wobble)
const SAME_RATIO = 0.25;
const SAME_STEEP_S = 2;
const LINK_CHUNK = 400; // Beanconqueror's handoff decoder accepts at most 400 characters per chunk
const SCOPE = "flowstate";
const NAME = "Flow State mailbox";
let schemaReady = false;

const SERVER_INSTRUCTIONS = `Flow State mailbox for the owner's Flow State coffee and tea app (a Beanconqueror fork). Use it whenever the user talks about their coffee, tea, beans, grinders, brewers or brews. Tea is its own category: teas, past_teas and tea_brews are tea; beans, past_beans and brews are coffee. Keep them apart, and don't bring up one when the user asks about the other.
- Before recommending a recipe or answering about their gear or beans, call get_coffee_context: it holds their current beans, grinders (with burrs in the name or note), brewers, water and recent brews with ratings. Grind settings are only meaningful for the grinder they were recorded on.
- To answer questions about past brews ("what worked best for this bean?"), call search_brews, e.g. with bean and sort: rating; it covers the whole history, not just recent brews.
- When the user describes a brew they made ("18 g of X, 93 C, 45 s bloom, 3 pours..."), call propose_brew. Use names exactly as they appear in get_coffee_context when they match. Ask only if the dose, water or method is truly unclear.
- When the user shows or describes a new bag and wants a recipe: read the bag (look up the roaster's page if you can), call get_coffee_context for their gear and water, and search_brews for similar coffees (same roaster, origin or process) to learn from their history. Recommend an exact recipe for their own grinder and brewer: dose, ratio, temperature, grind setting, bloom, pour structure and target time.
- Then offer to save it: propose_bean with what the bag and roaster say (don't invent details) plus the recipe, which is kept in the bean's note.
- Tea works the same way, with these differences. Pass drink: tea to search_brews. No grinder: leave grinder and grind_size out. dose_g is grams of leaf. Give each steep in infusions (water, seconds, temperature), with water_ml and brew_time_s as the totals. For a new tea, read the package, look up the seller's page if you can, and recommend leaf, water, temperature and a time for every steep, fitted to their brewer: a gaiwan usually means more leaf and several short steeps, a teapot or mug less leaf and one or a few longer ones. Save it with propose_bean, always with tea_type.
- If they brew tea in something get_coffee_context doesn't list, set brewer_type in propose_brew when it's a gaiwan or a teapot, so the app can offer to add it.
- When the user says how a cup tasted and wants it better ("sour and thin", "bitter finish"), call fix_cup. If that cup isn't logged in the app yet, pass its settings in cup. Tell them the ONE change and what stays the same, and mention what last_change shows about the change before it. Turn "finer" or "coarser" into a real setting for their grinder. Put their taste words in the brew's note when you log it, so the next cup can be compared.
- To dial in a new bag, plan 3 or 4 brews that change one setting at a time and save them with plan_dial_in; ask first which brewer and grinder if unclear. The first brew is your best starting recipe. After each cup get a rating and taste, log it with propose_brew using the exact settings, and call check_dial_in for progress, the next brew and the leader. If a taste shows the rest of the plan is wrong, save a revised full plan; keep the brews already made in it. Dial-in plans are for coffee only; for tea, use fix_cup after each session.
- A brew logged with propose_brew only shows up in fix_cup, search_brews and check_dial_in after the user saves it in Flow State.
- Brews and beans: nothing is saved until the user confirms in Flow State. Tell the user it's waiting in the app, and give them the link from the reply too: tapping it on their phone opens the same import.
- For recommendations, separate what their own brew history shows from general guidance, and say how confident you are.`;

const NUM = (min, max, description) => ({
  type: "number",
  minimum: min,
  maximum: max,
  description,
});
const TEXT = (max, description) => ({
  type: "string",
  maxLength: max,
  description,
});
const IDEMPOTENCY = {
  type: "string",
  minLength: 8,
  maxLength: 80,
  description:
    "A new random ID for this proposal (for example a UUID). Reuse it only to retry the same call.",
};

// Same keys as the app's TEA_TYPES enum.
const TEA_TYPES = [
  "GREEN",
  "WHITE",
  "YELLOW",
  "OOLONG",
  "BLACK",
  "DARK",
  "HERBAL",
  "OTHER",
];

const BEAN_FIELDS = {
  name: {
    type: "string",
    minLength: 1,
    maxLength: 200,
    description:
      "Bean name as on the bag, or the existing name from get_coffee_context.",
  },
  roaster: TEXT(200, "Roaster"),
  roasting_date: {
    type: "string",
    pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$",
    description: "Roast date, YYYY-MM-DD",
  },
  origin: TEXT(200, "Country of origin"),
  region: TEXT(200, "Region"),
  farm: TEXT(200, "Farm or washing station"),
  farmer: TEXT(200, "Producer"),
  elevation: TEXT(100, "Elevation in metres, as text (a range is fine)"),
  process: TEXT(200, "Processing method, e.g. washed, natural, anaerobic"),
  variety: TEXT(200, "Variety or varieties"),
  aromatics: TEXT(2000, "Tasting notes from the roaster"),
  note: TEXT(
    4000,
    "Anything else worth keeping, including the roaster's brew recommendation",
  ),
  decaffeinated: { type: "boolean" },
  tea_type: {
    type: "string",
    enum: TEA_TYPES,
    description:
      "Set this only when it is tea, and always then. DARK is pu-erh and other fermented teas, HERBAL is anything without tea leaves. For tea, name is the tea, roaster the seller, variety the cultivar, and harvest or pressing year goes in note.",
  },
};

const BEAN = {
  type: "object",
  additionalProperties: false,
  required: ["name"],
  properties: BEAN_FIELDS,
};

const POUR = {
  type: "object",
  additionalProperties: false,
  required: ["water_g"],
  properties: {
    start_s: NUM(
      0,
      3600,
      "Seconds from the start of the brew when this pour began",
    ),
    water_g: NUM(0, 5000, "Grams of water in this pour (not cumulative)"),
    note: TEXT(200, "Technique, e.g. center pour, swirl, Melodrip"),
  },
};

const INFUSIONS = {
  type: "array",
  maxItems: 20,
  description: "Tea only: each steep in order",
  items: {
    type: "object",
    additionalProperties: false,
    required: ["steep_s"],
    properties: {
      steep_s: NUM(0, 86400, "Steep time in seconds"),
      water_g: NUM(0, 5000, "Grams of water in this steep"),
      temperature_c: NUM(0, 100, "Water temperature in Celsius"),
      note: TEXT(200, "e.g. rinse, discarded; or how this steep tasted"),
    },
  },
};

const RECIPE = {
  type: "object",
  additionalProperties: false,
  required: ["method", "dose_g", "water_ml"],
  description:
    "A starting recipe recommended for this bean on the owner's own gear. It is saved in the bean's note, so later chats can see it.",
  properties: {
    method: TEXT(200, "Brewer / method name as in get_coffee_context"),
    grinder: TEXT(200, "Grinder name as in get_coffee_context"),
    grind_size: TEXT(100, "Setting on that grinder"),
    dose_g: NUM(0, 200, "Coffee dose or tea leaf in grams"),
    water_ml: NUM(0, 100000, "Total brew water in ml (grams)"),
    temperature_c: NUM(0, 100, "Water temperature in Celsius"),
    bloom_time_s: NUM(0, 3600, "Bloom time in seconds"),
    pours: {
      type: "array",
      maxItems: 20,
      items: POUR,
      description: "Pour structure in order, including the bloom pour",
    },
    infusions: INFUSIONS,
    target_brew_time_s: NUM(
      0,
      86400,
      "Target total brew time in seconds (for tea, all steeps together)",
    ),
    why: TEXT(
      1000,
      "Short reasoning: what in the bag, the owner's history or general guidance led here",
    ),
    confidence: { type: "string", enum: ["low", "medium", "high"] },
  },
};

const WRITE_HINTS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const SETTINGS = {
  grind_size: {
    type: "string",
    minLength: 1,
    maxLength: 100,
    description: "Setting on that grinder",
  },
  temperature_c: NUM(1, 100, "Water temperature in Celsius"),
  dose_g: NUM(1, 200, "Coffee dose in grams"),
  water_ml: NUM(1, 100000, "Total brew water in ml (grams)"),
};

const DAY_PATTERN = "^[0-9]{4}-[0-9]{2}-[0-9]{2}$";

const TASTES = {
  // extraction: 1 = needs more, -1 = needs less. strength: 1 = needs stronger, -1 = needs weaker.
  sour: { extraction: 1 },
  salty: { extraction: 1 },
  bitter: { extraction: -1 },
  dry: { extraction: -1 },
  thin: { strength: 1 },
  strong: { strength: -1 },
  flat: { extraction: 1 },
};

const TOOLS = [
  {
    name: "get_coffee_context",
    title: "Get coffee and tea inventory and history",
    description:
      "Returns the owner's current beans and teas, grinders, brewers, water and recent brews as last uploaded by the Flow State app, with the upload time.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        recent_brews: {
          type: "integer",
          minimum: 0,
          maximum: 200,
          description: "How many recent brews to include (default 30).",
        },
        bean_name: TEXT(
          200,
          "Only include brews of beans whose name contains this text.",
        ),
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "propose_brew",
    title: "Propose a brew to log",
    annotations: WRITE_HINTS,
    description:
      "Sends one brew to Flow State. The owner confirms it in the app before it is saved; missing beans, grinders or brewers are offered for creation there.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["idempotency_key", "brew"],
      properties: {
        idempotency_key: IDEMPOTENCY,
        brew: {
          type: "object",
          additionalProperties: false,
          required: ["method", "water_ml", "brew_time_s"],
          properties: {
            date: {
              type: "string",
              pattern:
                "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\\.[0-9]{1,3})?)?(Z|[+-][0-9]{2}:[0-9]{2})$",
              description:
                "When it was brewed, ISO 8601 with offset. Defaults to now.",
            },
            method: {
              type: "string",
              minLength: 1,
              maxLength: 200,
              description:
                "Brewer / preparation method name, e.g. the existing name from get_coffee_context.",
            },
            bean_name: TEXT(200, "Bean name"),
            grinder: TEXT(200, "Grinder name as in get_coffee_context"),
            grind_size: TEXT(
              100,
              "Grind setting on that grinder, as the user says it",
            ),
            grinder_rpm: NUM(0, 3000, "Grinder RPM, if variable"),
            dose_g: NUM(0, 200, "Coffee dose or tea leaf in grams"),
            water_ml: NUM(0, 100000, "Total brew water in ml (grams)"),
            beverage_g: NUM(0, 100000, "Beverage weight in grams, if known"),
            temperature_c: NUM(0, 100, "Water temperature in Celsius"),
            brew_time_s: NUM(
              0,
              86400,
              "Total brew time in seconds (for tea, all steeps together)",
            ),
            bloom_time_s: NUM(0, 3600, "Bloom time in seconds"),
            first_drip_time_s: NUM(0, 3600, "Time to first drip in seconds"),
            rating: {
              type: "integer",
              minimum: 0,
              maximum: 10,
              description:
                "Owner's rating on their own scale (rating_scale in get_coffee_context), only if they gave one",
            },
            pours: {
              type: "array",
              maxItems: 20,
              items: POUR,
              description: "Pour structure in order, including the bloom pour",
            },
            infusions: INFUSIONS,
            brewer_type: {
              type: "string",
              enum: ["GAIWAN", "TEAPOT"],
              description:
                "Only for a tea brewer that get_coffee_context doesn't list yet, so the app can offer to add it",
            },
            note: TEXT(4000, "Tasting notes and anything else the owner said"),
          },
        },
        bean: {
          ...BEAN,
          description:
            "Details for the bean, only if it may not exist in the app yet.",
        },
      },
    },
  },
  {
    name: "propose_bean",
    title: "Propose a new bag of beans or tea",
    description:
      "Sends a new coffee bean or tea to Flow State, from a bag photo or a roaster's description, optionally with the starting recipe you recommended. The owner confirms it in the app before it is saved.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["idempotency_key", "bean"],
      properties: { idempotency_key: IDEMPOTENCY, bean: BEAN, recipe: RECIPE },
    },
    annotations: WRITE_HINTS,
  },
  {
    name: "search_brews",
    title: "Search brew history",
    description:
      "Searches the owner's whole brew history as last uploaded by the Flow State app. Filter by bean, method, grinder, rating, dates or note text, and sort by rating to find what worked best. Read-only.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        drink: {
          type: "string",
          enum: ["coffee", "tea"],
          description:
            "Which brews to search. Coffee and tea are never mixed. Default coffee.",
        },
        bean: TEXT(
          200,
          "Bean or tea name contains this text (case-insensitive)",
        ),
        method: TEXT(200, "Brewer / method name contains this text"),
        grinder: TEXT(200, "Grinder name contains this text"),
        text: TEXT(200, "Note contains this text, e.g. a tasting word"),
        coffee: TEXT(
          200,
          "Find brews of similar coffees or teas: matches the roaster or seller, origin, region, variety, process, roast, tea type or their notes, including finished bags (e.g. 'Kenya', 'anaerobic', 'oolong')",
        ),
        min_rating: NUM(0, 10, "Only brews rated at least this (owner scale)"),
        since: {
          type: "string",
          pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$",
          description: "Brewed on or after this date, YYYY-MM-DD",
        },
        until: {
          type: "string",
          pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$",
          description: "Brewed on or before this date, YYYY-MM-DD",
        },
        sort: {
          type: "string",
          enum: ["rating", "newest", "oldest"],
          description:
            "rating = best first (ties newest first). Default newest.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Max brews to return (default 20)",
        },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "fix_cup",
    title: "Fix a cup from how it tasted",
    description:
      "For filter coffee and tea: turns how a cup tasted into ONE setting to change next (grind, temperature or ratio; for tea, steep time instead of grind), and compares the cup with the one before it on the same bean, brewer and grinder. Uses the latest matching logged brew unless cup is given. Read-only.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["taste"],
      properties: {
        taste: {
          type: "array",
          minItems: 1,
          maxItems: 4,
          items: { type: "string", enum: Object.keys(TASTES) },
          description:
            "What was wrong, closest words: sour (sharp, grassy), salty, bitter (harsh, ashy), dry (astringent, rough finish), thin (weak, watery), strong (heavy, intense), flat (dull, muted)",
        },
        bean: TEXT(200, "Bean name contains this text"),
        method: TEXT(200, "Brewer / method name contains this text"),
        grinder: TEXT(200, "Grinder name contains this text"),
        cup: {
          type: "object",
          additionalProperties: false,
          description:
            "The cup's own settings, only when it isn't saved in the app yet. Then also give bean, method and, for coffee, grinder.",
          properties: {
            ...SETTINGS,
            brew_time_s: NUM(
              1,
              86400,
              "Tea only: all steeps together, seconds",
            ),
            tea: {
              type: "boolean",
              description:
                "True when the cup is tea and the tea isn't in the app yet",
            },
            rating: NUM(0, 10, "Owner's rating, only if they gave one"),
          },
        },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "plan_dial_in",
    title: "Save a dial-in plan for a bag",
    description:
      "Saves a plan of 3 or 4 brews for one bag, each changing exactly one setting (grind, temperature or ratio) from an earlier brew in the plan. Kept in the mailbox so later chats can follow it; the app's data isn't changed. Saving again for the same bean revises its plan.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["bean", "method", "grinder", "brews"],
      properties: {
        bean: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "Bean name exactly as in get_coffee_context",
        },
        method: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "Brewer name exactly as in get_coffee_context",
        },
        grinder: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "Grinder name exactly as in get_coffee_context",
        },
        count_from: {
          type: "string",
          pattern: DAY_PATTERN,
          description:
            "Count brews from this date (YYYY-MM-DD). Set it to today when starting over on a new bag with the same name; leave it out otherwise.",
        },
        brews: {
          type: "array",
          minItems: 3,
          maxItems: 4,
          description: "The planned brews in order, best starting recipe first",
          items: {
            type: "object",
            additionalProperties: false,
            required: Object.keys(SETTINGS),
            properties: {
              ...SETTINGS,
              why: TEXT(500, "What this brew tests, in a sentence"),
            },
          },
        },
      },
    },
    annotations: WRITE_HINTS,
  },
  {
    name: "check_dial_in",
    title: "Check a dial-in plan",
    description:
      "Shows a bag's dial-in plan next to the brews logged for it: what is done, what to brew next, and which brew is winning by the owner's ratings. Read-only.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        bean: TEXT(
          200,
          "Bean name contains this text. Without it, the most recently saved plan.",
        ),
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_proposal_status",
    title: "Check a proposal",
    description: "Shows whether the owner has applied or dismissed a proposal.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["proposal_id"],
      properties: {
        proposal_id: { type: "string", minLength: 4, maxLength: 20 },
      },
    },
    annotations: { readOnlyHint: true },
  },
];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (path === "/") return statusPage(env, url);
      if (path.startsWith("/.well-known/oauth-protected-resource"))
        return json(resourceMetadata(url));
      if (
        path === "/.well-known/oauth-authorization-server" ||
        path === "/.well-known/openid-configuration"
      )
        return json(authServerMetadata(url));
      if (!env.DB)
        return plain(
          503,
          "Setup isn't finished: connect the D1 database to this Worker as DB.",
        );
      if (!ownerCodeOk(env))
        return plain(
          503,
          "Setup isn't finished: add a secret named OWNER_CODE with 12 or more characters.",
        );
      await ensureSchema(env);
      if (path === "/register") return await register(request, env);
      if (path === "/authorize") return await authorize(request, env, url);
      if (path === "/token") return await token(request, env);
      if (path === "/mcp") return await handleMcp(request, env, url);
      if (path.startsWith("/app/"))
        return await handleApp(request, env, path.slice(5).split("/"));
      return plain(404, "Not found");
    } catch (err) {
      console.log("error", err && err.stack ? err.stack : String(err));
      return plain(500, "Server error. Nothing was changed.");
    }
  },
};

// ---------------------------------------------------------------- storage

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, name TEXT, created_at INTEGER NOT NULL, last_seen INTEGER)",
  "CREATE TABLE IF NOT EXISTS clients (id TEXT PRIMARY KEY, name TEXT, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS auth_codes (hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL, expires_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, client_id TEXT NOT NULL, expires_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS failures (who TEXT NOT NULL, at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS proposals (id TEXT PRIMARY KEY, kind TEXT NOT NULL, idem_key TEXT UNIQUE NOT NULL, summary TEXT NOT NULL, payload TEXT NOT NULL, client TEXT, status TEXT NOT NULL, created_at INTEGER NOT NULL, decided_at INTEGER)",
  "CREATE TABLE IF NOT EXISTS context (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL, updated_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS dial_ins (id INTEGER PRIMARY KEY AUTOINCREMENT, bean TEXT NOT NULL, plan TEXT NOT NULL, count_from INTEGER NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, client TEXT, created_at INTEGER NOT NULL)",
];

async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  schemaReady = true;
}

async function cleanup(env) {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM proposals WHERE created_at < ?1").bind(
      now - RETENTION_MS,
    ),
    env.DB.prepare("DELETE FROM dial_ins WHERE created_at < ?1").bind(
      now - PLAN_RETENTION_MS,
    ),
    env.DB.prepare("DELETE FROM auth_codes WHERE expires_at < ?1").bind(now),
    env.DB.prepare("DELETE FROM tokens WHERE expires_at < ?1").bind(now),
    env.DB.prepare("DELETE FROM failures WHERE at < ?1").bind(
      now - 15 * 60 * 1000,
    ),
    env.DB.prepare("DELETE FROM sessions WHERE created_at < ?1").bind(
      now - RETENTION_MS,
    ),
  ]);
}

// ---------------------------------------------------------------- owner code, hashing, rate limits

function ownerCodeOk(env) {
  return (
    typeof env.OWNER_CODE === "string" && env.OWNER_CODE.trim().length >= 12
  );
}

async function sha256(text) {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return b64url(new Uint8Array(buf));
}

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken(bytes = 32) {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

function randomCode(n) {
  const bytes = crypto.getRandomValues(new Uint8Array(n));
  let s = "";
  for (const b of bytes) s += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return s;
}

async function safeEqual(a, b) {
  // Compare hashes so the time taken doesn't depend on where the strings differ.
  const [x, y] = await Promise.all([sha256(String(a)), sha256(String(b))]);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++)
    diff |= (x.charCodeAt(i) || 0) ^ (y.charCodeAt(i) || 0);
  return diff === 0;
}

function who(request) {
  return request.headers.get("CF-Connecting-IP") || "local";
}

async function tooManyFailures(env, request) {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM failures WHERE who = ?1 AND at > ?2",
  )
    .bind(who(request), Date.now() - 15 * 60 * 1000)
    .first();
  return (row ? row.n : 0) >= MAX_FAILED_CODES;
}

async function checkOwnerCode(env, request, given) {
  if (await tooManyFailures(env, request)) return "locked";
  if (
    typeof given === "string" &&
    (await safeEqual(given.trim(), env.OWNER_CODE.trim()))
  )
    return "ok";
  await env.DB.prepare("INSERT INTO failures (who, at) VALUES (?1, ?2)")
    .bind(who(request), Date.now())
    .run();
  return "wrong";
}

// ---------------------------------------------------------------- OAuth 2.1 for AI apps

function resourceMetadata(url) {
  return {
    resource: `${url.origin}/mcp`,
    authorization_servers: [url.origin],
    bearer_methods_supported: ["header"],
    scopes_supported: [SCOPE],
    resource_name: NAME,
  };
}

function authServerMetadata(url) {
  return {
    issuer: url.origin,
    authorization_endpoint: `${url.origin}/authorize`,
    token_endpoint: `${url.origin}/token`,
    registration_endpoint: `${url.origin}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
  };
}

function redirectAllowed(uri) {
  let u;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash) return false;
  if (u.protocol === "https:") return true;
  return (
    u.protocol === "http:" &&
    (u.hostname === "localhost" || u.hostname === "127.0.0.1")
  );
}

async function register(request, env) {
  if (request.method !== "POST") return plain(405, "POST only");
  const body = await readJson(request, 20000);
  if (
    !body ||
    !Array.isArray(body.redirect_uris) ||
    body.redirect_uris.length === 0 ||
    body.redirect_uris.length > 5
  ) {
    return json(
      {
        error: "invalid_redirect_uri",
        error_description: "Send 1 to 5 redirect_uris.",
      },
      400,
    );
  }
  const uris = body.redirect_uris.map(String);
  if (!uris.every(redirectAllowed))
    return json(
      {
        error: "invalid_redirect_uri",
        error_description:
          "Redirect URIs must use https (or http on localhost).",
      },
      400,
    );
  const count = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM clients",
  ).first();
  if (count && count.n >= MAX_CLIENTS)
    return json(
      {
        error: "invalid_client_metadata",
        error_description:
          "Too many registered apps. Remove AI access in Flow State and connect again.",
      },
      400,
    );
  const id = "c_" + randomToken(16);
  const name = String(body.client_name || "AI app").slice(0, 80);
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO clients (id, name, redirect_uris, created_at) VALUES (?1, ?2, ?3, ?4)",
  )
    .bind(id, name, JSON.stringify(uris), now)
    .run();
  return json(
    {
      client_id: id,
      client_id_issued_at: Math.floor(now / 1000),
      client_name: name,
      redirect_uris: uris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
    201,
  );
}

async function authorize(request, env, url) {
  const p =
    request.method === "POST"
      ? Object.fromEntries(await request.formData())
      : Object.fromEntries(url.searchParams);
  const client = p.client_id
    ? await env.DB.prepare("SELECT * FROM clients WHERE id = ?1")
        .bind(String(p.client_id))
        .first()
    : null;
  if (!client)
    return page(
      "Unknown app",
      "<p>This app isn't registered with your Flow State mailbox. Remove the connector and add it again.</p>",
      400,
    );
  const uris = JSON.parse(client.redirect_uris);
  if (!uris.includes(p.redirect_uri))
    return page(
      "Wrong return address",
      "<p>The app's return address doesn't match what it registered. Nothing was approved.</p>",
      400,
    );
  const back = (params) => {
    const u = new URL(p.redirect_uri);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    if (p.state) u.searchParams.set("state", p.state);
    return Response.redirect(u.toString(), 302);
  };
  if (p.response_type !== "code")
    return back({ error: "unsupported_response_type" });
  if (
    p.code_challenge_method !== "S256" ||
    !/^[A-Za-z0-9_-]{43,128}$/.test(p.code_challenge || "")
  )
    return back({
      error: "invalid_request",
      error_description: "PKCE with S256 is required",
    });
  if (
    p.resource &&
    p.resource !== `${url.origin}/mcp` &&
    p.resource !== url.origin
  )
    return back({ error: "invalid_target" });

  if (request.method === "GET") return approvalForm(client, p, "");
  if (p.decision === "deny") return back({ error: "access_denied" });
  const result = await checkOwnerCode(env, request, p.owner_code);
  if (result === "locked")
    return approvalForm(
      client,
      p,
      "Too many wrong codes. Wait 15 minutes, then try again.",
    );
  if (result === "wrong")
    return approvalForm(
      client,
      p,
      "That code isn't right. Check the OWNER_CODE secret in Cloudflare.",
    );
  const code = randomToken(32);
  await env.DB.prepare(
    "INSERT INTO auth_codes (hash, client_id, redirect_uri, challenge, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)",
  )
    .bind(
      await sha256(code),
      client.id,
      p.redirect_uri,
      p.code_challenge,
      Date.now() + AUTH_CODE_TTL_MS,
    )
    .run();
  return back({ code });
}

function approvalForm(client, p, error) {
  const host = new URL(p.redirect_uri).host;
  const keep = [
    "client_id",
    "redirect_uri",
    "response_type",
    "code_challenge",
    "code_challenge_method",
    "state",
    "scope",
    "resource",
  ]
    .filter((k) => p[k])
    .map((k) => `<input type="hidden" name="${k}" value="${esc(p[k])}">`)
    .join("");
  return page(
    "Connect an AI app to Flow State",
    `<p><b>${esc(client.name)}</b> (returns to ${esc(host)}) wants to read your coffee inventory and send brew and bean proposals to your Flow State mailbox. It can't change the app: you still confirm each one in Flow State.</p>
${error ? `<p class="err">${esc(error)}</p>` : ""}
<form method="post">${keep}
<label>Owner code<br><input name="owner_code" type="password" autocomplete="current-password" required></label>
<p><button name="decision" value="allow">Allow</button> <button name="decision" value="deny" class="secondary">Deny</button></p>
</form>`,
    error ? 401 : 200,
  );
}

async function token(request, env) {
  if (request.method !== "POST") return plain(405, "POST only");
  const type = request.headers.get("Content-Type") || "";
  const p = type.includes("application/json")
    ? (await readJson(request, 20000)) || {}
    : Object.fromEntries(await request.formData());
  const fail = (error, description) =>
    json({ error, error_description: description }, 400);
  if (p.grant_type === "authorization_code") {
    const row = await env.DB.prepare("SELECT * FROM auth_codes WHERE hash = ?1")
      .bind(await sha256(String(p.code || "")))
      .first();
    if (row)
      await env.DB.prepare("DELETE FROM auth_codes WHERE hash = ?1")
        .bind(row.hash)
        .run(); // single use
    if (!row || row.expires_at < Date.now())
      return fail("invalid_grant", "The code is unknown, used or expired.");
    if (row.client_id !== p.client_id || row.redirect_uri !== p.redirect_uri)
      return fail("invalid_grant", "The code was issued to a different app.");
    const verifier = String(p.code_verifier || "");
    if (
      !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
      (await sha256(verifier)) !== row.challenge
    )
      return fail("invalid_grant", "PKCE check failed.");
    return json(await issueTokens(env, row.client_id), 200);
  }
  if (p.grant_type === "refresh_token") {
    const hash = await sha256(String(p.refresh_token || ""));
    const row = await env.DB.prepare(
      "SELECT * FROM tokens WHERE hash = ?1 AND kind = 'refresh'",
    )
      .bind(hash)
      .first();
    if (row)
      await env.DB.prepare("DELETE FROM tokens WHERE hash = ?1")
        .bind(hash)
        .run(); // rotate
    if (
      !row ||
      row.expires_at < Date.now() ||
      (p.client_id && p.client_id !== row.client_id)
    )
      return fail("invalid_grant", "Sign in again.");
    return json(await issueTokens(env, row.client_id), 200);
  }
  return fail(
    "unsupported_grant_type",
    "Use authorization_code or refresh_token.",
  );
}

async function issueTokens(env, clientId) {
  const access = randomToken(32);
  const refresh = randomToken(32);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO tokens (hash, kind, client_id, expires_at) VALUES (?1, 'access', ?2, ?3)",
    ).bind(await sha256(access), clientId, now + ACCESS_TTL_MS),
    env.DB.prepare(
      "INSERT INTO tokens (hash, kind, client_id, expires_at) VALUES (?1, 'refresh', ?2, ?3)",
    ).bind(await sha256(refresh), clientId, now + REFRESH_TTL_MS),
  ]);
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_MS / 1000,
    refresh_token: refresh,
    scope: SCOPE,
  };
}

function bearer(request) {
  const m = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/.exec(
    request.headers.get("Authorization") || "",
  );
  return m ? m[1] : null;
}

async function accessClient(env, request) {
  const t = bearer(request);
  if (!t) return null;
  const row = await env.DB.prepare(
    "SELECT t.client_id, c.name FROM tokens t JOIN clients c ON c.id = t.client_id WHERE t.hash = ?1 AND t.kind = 'access' AND t.expires_at > ?2",
  )
    .bind(await sha256(t), Date.now())
    .first();
  return row || null;
}

// ---------------------------------------------------------------- MCP endpoint

async function handleMcp(request, env, url) {
  const client = await accessClient(env, request);
  if (!client) {
    return new Response(
      JSON.stringify({
        error: "invalid_token",
        error_description: "Sign in to the Flow State mailbox.",
      }),
      {
        status: 401,
        headers: {
          "Content-Type": "application/json",
          "WWW-Authenticate": `Bearer resource_metadata="${url.origin}/.well-known/oauth-protected-resource/mcp"`,
        },
      },
    );
  }
  if (request.method !== "POST")
    return new Response("This MCP server takes POST only.", {
      status: 405,
      headers: { Allow: "POST" },
    });
  const raw = await request.text();
  if (raw.length > 300000)
    return json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Request too large" },
      },
      413,
    );
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: the body must be JSON." },
      },
      400,
    );
  }
  const ctx = {
    env,
    request,
    client: appName(client.name) || client.name,
    newSession: null,
  };
  const messages = Array.isArray(body) ? body : [body];
  const replies = [];
  for (const msg of messages) {
    const reply = await handleRpc(msg, ctx);
    if (reply) replies.push(reply);
  }
  const headers = {};
  if (ctx.newSession) headers["Mcp-Session-Id"] = ctx.newSession;
  if (replies.length === 0) return new Response(null, { status: 202, headers });
  return json(Array.isArray(body) ? replies : replies[0], 200, headers);
}

function appName(text) {
  if (/claude|anthropic/i.test(text)) return "Claude";
  if (/openai|chatgpt/i.test(text)) return "ChatGPT";
  if (/gemini|google/i.test(text)) return "Gemini";
  return "";
}

async function handleRpc(msg, ctx) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return {
      jsonrpc: "2.0",
      id: msg && msg.id !== undefined ? msg.id : null,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 message." },
    };
  }
  if (typeof msg.method !== "string") return null;
  if (msg.id === undefined || msg.id === null) return null;
  const id = msg.id;
  const params = msg.params || {};
  try {
    switch (msg.method) {
      case "initialize": {
        const asked = params.protocolVersion;
        const sid = crypto.randomUUID();
        await ctx.env.DB.prepare(
          "INSERT INTO sessions (id, client, created_at) VALUES (?1, ?2, ?3)",
        )
          .bind(sid, ctx.client, Date.now())
          .run();
        ctx.newSession = sid;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: PROTOCOL_VERSIONS.includes(asked)
              ? asked
              : "2025-06-18",
            capabilities: { tools: { listChanged: false } },
            serverInfo: {
              name: "flowstate-mailbox",
              title: NAME,
              version: VERSION,
            },
            instructions: SERVER_INSTRUCTIONS,
          },
        };
      }
      case "ping":
      case "logging/setLevel":
        return { jsonrpc: "2.0", id, result: {} };
      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
      case "tools/call":
        return { jsonrpc: "2.0", id, result: await callTool(params, ctx) };
      case "resources/list":
        return { jsonrpc: "2.0", id, result: { resources: [] } };
      case "resources/templates/list":
        return { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };
      case "prompts/list":
        return { jsonrpc: "2.0", id, result: { prompts: [] } };
      default:
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "Method not found: " + msg.method },
        };
    }
  } catch (err) {
    if (err && err.rpcCode)
      return {
        jsonrpc: "2.0",
        id,
        error: { code: err.rpcCode, message: err.message },
      };
    console.log("rpc error", err && err.stack ? err.stack : String(err));
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: "Internal error. Nothing was saved." },
    };
  }
}

class ToolProblem extends Error {}

async function callTool(params, ctx) {
  const tool = TOOLS.find((t) => t.name === params.name);
  if (!tool) {
    const err = new Error("Unknown tool: " + params.name);
    err.rpcCode = -32602;
    throw err;
  }
  const args =
    params.arguments && typeof params.arguments === "object"
      ? params.arguments
      : {};
  try {
    const problems = validate(tool.inputSchema, args, "");
    if (problems.length) throw new ToolProblem(formatProblems(problems));
    const out = await TOOL_HANDLERS[tool.name](args, ctx);
    return {
      content: [{ type: "text", text: JSON.stringify(out, null, 2) }],
      structuredContent: out,
    };
  } catch (err) {
    if (!(err instanceof ToolProblem)) throw err;
    return { content: [{ type: "text", text: err.message }], isError: true };
  }
}

// ---------------------------------------------------------------- tools

const TOOL_HANDLERS = {
  async get_coffee_context(args, ctx) {
    const row = await ctx.env.DB.prepare(
      "SELECT body, updated_at FROM context WHERE id = 1",
    ).first();
    if (!row)
      throw new ToolProblem(
        "Flow State hasn't uploaded its inventory yet. Ask the owner to open Flow State > Settings > AI mailbox and pair the phone.",
      );
    const body = JSON.parse(row.body);
    const limit = args.recent_brews === undefined ? 30 : args.recent_brews;
    const recent = (brews) =>
      listOf(brews)
        .filter((b) => contains(b.bean, args.bean_name))
        .slice(0, limit);
    return {
      uploaded_at: new Date(row.updated_at).toISOString(),
      age_hours: Math.round((Date.now() - row.updated_at) / 36e5),
      ...body,
      brews: recent(body.brews),
      tea_brews: recent(body.tea_brews),
    };
  },

  async propose_brew(args, ctx) {
    const envelope = brewEnvelope(args.brew, args.bean);
    envelope.imported.sourceName = ctx.client || "AI";
    envelope.imported.params.ref = args.idempotency_key; // lets the app spot a proposal already imported by tapping its link
    const summary = brewSummary(args.brew);
    return await saveProposal(
      ctx,
      "brew",
      args.idempotency_key,
      summary,
      envelope,
    );
  },

  async propose_bean(args, ctx) {
    const bean = handoffBean(args.bean);
    if (args.recipe) {
      const text = recipeText(args.recipe);
      bean.note = bean.note ? `${bean.note}\n\n${text}` : text;
    }
    if (Object.keys(bean).length < 2)
      throw new ToolProblem(
        "Not saved. Give at least one detail besides the name (roaster, origin, process...), so Flow State can create the bean.",
      );
    // The handoff decoder requires a brew block; for a bean-only proposal the app reads only the bean.
    const envelope = {
      v: 1,
      app: { name: "Flow State mailbox", version: VERSION },
      brew: {
        date: new Date().toISOString(),
        waterIn: { value: 0, unit: "ml" },
        beverageOut: { value: 0, unit: "g" },
        brewTime: 0,
        preparationMethod: " ",
      },
      bean,
      imported: {
        source: "flowstate-mailbox",
        sourceName: ctx.client || "AI",
        schema: 1,
        params: { kind: "bean", ref: args.idempotency_key },
      },
    };
    const summary = [args.bean.name, args.bean.roaster]
      .filter(Boolean)
      .join(" · ");
    return await saveProposal(
      ctx,
      "bean",
      args.idempotency_key,
      summary,
      envelope,
    );
  },

  async search_brews(args, ctx) {
    const row = await ctx.env.DB.prepare(
      "SELECT body, updated_at FROM context WHERE id = 1",
    ).first();
    if (!row)
      throw new ToolProblem(
        "Flow State hasn't uploaded its brews yet. Ask the owner to open Flow State > AI mailbox and pair the phone.",
      );
    const body = JSON.parse(row.body);
    const tea = args.drink === "tea";
    const all = listOf(tea ? body.tea_brews : body.brews);
    const has = (v, needle) =>
      !needle ||
      String(v || "")
        .toLowerCase()
        .includes(needle.trim().toLowerCase());
    const day = (b) => String(b.date || "").slice(0, 10);
    let similar = null;
    if (args.coffee) {
      const beans = tea
        ? [...listOf(body.teas), ...listOf(body.past_teas)]
        : [...listOf(body.beans), ...listOf(body.past_beans)];
      const facts = (x) =>
        [
          x.roaster,
          x.roast,
          x.tea_type,
          x.aromatics,
          ...(x.origins || []).flatMap((o) => [
            o.country,
            o.region,
            o.farm,
            o.variety,
            o.processing,
          ]),
        ].join(" ");
      similar = new Set(
        beans.filter((x) => has(facts(x), args.coffee)).map((x) => x.name),
      );
    }
    let found = all.filter(
      (b) =>
        has(b.bean, args.bean) &&
        (!similar || similar.has(b.bean)) &&
        has(b.method, args.method) &&
        has(b.grinder, args.grinder) &&
        has(b.note, args.text) &&
        (args.min_rating === undefined ||
          (typeof b.rating === "number" && b.rating >= args.min_rating)) &&
        (!args.since || day(b) >= args.since) &&
        (!args.until || day(b) <= args.until),
    );
    const time = (b) => Date.parse(b.date || "") || 0;
    const sort = args.sort || "newest";
    found.sort((a, b) =>
      sort === "oldest"
        ? time(a) - time(b)
        : sort === "rating"
          ? (b.rating || 0) - (a.rating || 0) || time(b) - time(a)
          : time(b) - time(a),
    );
    const rated = found.filter(
      (b) => typeof b.rating === "number" && b.rating > 0,
    );
    const limit = args.limit || 20;
    return {
      uploaded_at: new Date(row.updated_at).toISOString(),
      rating_scale: body.rating_scale,
      history_size: all.length,
      matches: found.length,
      rated_matches: rated.length,
      average_rating: rated.length
        ? Math.round(
            (rated.reduce((s, b) => s + b.rating, 0) / rated.length) * 10,
          ) / 10
        : null,
      drink: tea ? "tea" : "coffee",
      note: "Grind settings only compare within the same grinder. A high rating on one brew is weak evidence; look for repeats.",
      brews: found.slice(0, limit),
    };
  },

  async fix_cup(args, ctx) {
    if (args.cup && !args.bean)
      throw new ToolProblem(
        "Give bean along with cup, so it can be compared with earlier cups of that coffee.",
      );
    const { brews, uploaded_at, rating_scale, isTea } = await loadBrews(ctx);
    const matching = brews.filter(
      (b) =>
        contains(b.bean, args.bean) &&
        contains(b.method, args.method) &&
        contains(b.grinder, args.grinder),
    );
    const latest = matching[0];
    if (!latest && !args.cup)
      throw new ToolProblem(
        "No logged brew matches. Check the names with get_coffee_context, or pass the cup's settings in cup.",
      );
    // With cup, the logged brews are only there to compare against.
    const cup = args.cup
      ? {
          bean: latest ? latest.bean : args.bean,
          method: latest ? latest.method : args.method,
          grinder: latest ? latest.grinder : args.grinder,
          ...args.cup,
        }
      : latest;
    const before = brews.find(
      (b) =>
        b !== cup &&
        brewTime(b) <= (args.cup ? Infinity : brewTime(cup)) &&
        sameName(b.bean, cup.bean) &&
        sameName(b.method, cup.method) &&
        sameName(b.grinder, cup.grinder),
    );
    const tea = Boolean(cup.tea) || isTea(cup.bean);
    const last = before ? compareBrews(before, cup, tea) : null;
    return {
      uploaded_at,
      rating_scale,
      cup: { source: args.cup ? "from the chat" : "logged brew", ...cup },
      change_next: nextChange(args.taste, cup, last, tea),
      last_change: last,
      previous_brew: before || null,
      note: `General brewing guidance applied to this cup, not proof. Check that cup is the one the owner means. ${tea ? "Steep time is all steeps together; spread a change over them, and see the brew's note for each steep." : "Grind numbers usually go up for coarser; confirm for this grinder."} If last_change got worse, going back to previous_brew is also a fair next step.`,
    };
  },

  async plan_dial_in(args, ctx) {
    const problems = planProblems(args.brews);
    if (problems.length) throw new ToolProblem(formatProblems(problems));
    const bean = args.bean.trim();
    if (await isKnownTea(ctx, bean))
      throw new ToolProblem(
        "Not saved. Dial-in plans are for coffee. For tea, log each session and use fix_cup for the next change.",
      );
    const now = Date.now();
    const old = await ctx.env.DB.prepare(
      "SELECT * FROM dial_ins WHERE lower(bean) = lower(?1) ORDER BY id DESC LIMIT 1",
    )
      .bind(bean)
      .first();
    let countFrom = now - PLAN_GRACE_MS;
    if (args.count_from) {
      countFrom = Date.parse(args.count_from + "T00:00:00Z");
      if (Number.isNaN(countFrom))
        throw new ToolProblem("Not saved. count_from isn't a real date.");
    } else if (old) countFrom = old.count_from;
    const plan = {
      method: args.method.trim(),
      grinder: args.grinder.trim(),
      brews: args.brews,
    };
    // Revisions are added, never overwritten; the newest one counts.
    await ctx.env.DB.prepare(
      "INSERT INTO dial_ins (bean, plan, count_from, created_at) VALUES (?1, ?2, ?3, ?4)",
    )
      .bind(bean, JSON.stringify(plan), countFrom, now)
      .run();
    return {
      saved: true,
      revised: Boolean(old),
      bean,
      ...plan,
      brews: describePlan(plan.brews),
      counts_brews_from: new Date(countFrom).toISOString(),
      next: "Saved in the mailbox, nothing to confirm in the app. After each cup, log it with propose_brew, then call check_dial_in.",
    };
  },

  async check_dial_in(args, ctx) {
    const { results } = await ctx.env.DB.prepare(
      "SELECT * FROM dial_ins ORDER BY id DESC",
    ).all();
    const row = results.find((x) => contains(x.bean, args.bean));
    if (!row)
      throw new ToolProblem(
        "No dial-in plan saved for that. Make one with plan_dial_in.",
      );
    const plan = JSON.parse(row.plan);
    const { brews, uploaded_at, rating_scale } = await loadBrews(ctx);
    const steps = describePlan(plan.brews).map((s) => ({ ...s, logged: [] }));
    const unmatched = [];
    const since = brews
      .filter(
        (b) => sameName(b.bean, row.bean) && brewTime(b) >= row.count_from,
      )
      .reverse();
    for (const b of since) {
      const fits =
        maybeSame(b.method, plan.method) && maybeSame(b.grinder, plan.grinder)
          ? steps.filter((s) => settingChanges(s, b).length === 0)
          : [];
      if (fits.length === 1) fits[0].logged.push(b);
      else
        unmatched.push({
          ...b,
          reason: fits.length
            ? `Missing settings: could be planned brew ${fits.map((s) => s.brew).join(" or ")}.`
            : "Settings, brewer or grinder differ from every planned brew.",
        });
    }
    for (const s of steps) {
      const rated = s.logged.filter(isRated);
      s.average_rating = rated.length ? average(rated) : null;
    }
    const next = steps.find((s) => !s.logged.length) || null;
    return {
      uploaded_at,
      rating_scale,
      bean: row.bean,
      method: plan.method,
      grinder: plan.grinder,
      finished: !next,
      next_brew: next,
      winner: pickWinner(steps),
      brews: steps,
      other_brews_of_this_bean: unmatched,
      note: "One cup per setting is weak evidence: treat a narrow lead as a tie and suggest repeating the top two.",
    };
  },

  async get_proposal_status(args, ctx) {
    const row = await ctx.env.DB.prepare(
      "SELECT * FROM proposals WHERE id = ?1",
    )
      .bind(args.proposal_id.trim().toUpperCase())
      .first();
    if (!row)
      throw new ToolProblem(
        "No proposal with that ID. Proposals are kept for 30 days.",
      );
    return {
      proposal_id: row.id,
      kind: row.kind,
      summary: row.summary,
      status: row.status,
      sent_at: new Date(row.created_at).toISOString(),
      decided_at: row.decided_at
        ? new Date(row.decided_at).toISOString()
        : null,
    };
  },
};

// ---------------------------------------------------------------- taste fixes and dial-in

// Unlike loadBrews, fine with a phone that hasn't uploaded yet.
async function isKnownTea(ctx, bean) {
  const row = await ctx.env.DB.prepare(
    "SELECT body FROM context WHERE id = 1",
  ).first();
  return Boolean(row) && teaNames(JSON.parse(row.body)).has(plainName(bean));
}

function teaNames(body) {
  return new Set(
    [...listOf(body.teas), ...listOf(body.past_teas)].map((x) =>
      plainName(x.name),
    ),
  );
}

async function loadBrews(ctx) {
  const row = await ctx.env.DB.prepare(
    "SELECT body, updated_at FROM context WHERE id = 1",
  ).first();
  if (!row)
    throw new ToolProblem(
      "Flow State hasn't uploaded its brews yet. Ask the owner to open Flow State > AI mailbox and pair the phone.",
    );
  const body = JSON.parse(row.body);
  const teas = teaNames(body);
  return {
    uploaded_at: new Date(row.updated_at).toISOString(),
    rating_scale: body.rating_scale,
    isTea: (bean) => teas.has(plainName(bean)),
    brews: [...listOf(body.brews), ...listOf(body.tea_brews)].sort(
      (a, b) => brewTime(b) - brewTime(a),
    ),
  };
}

const listOf = (v) => (Array.isArray(v) ? v : []);
const brewTime = (b) => Date.parse(b.date || "") || 0;
const plainName = (v) =>
  String(v ?? "")
    .trim()
    .toLowerCase();
const contains = (v, needle) =>
  !needle || plainName(v).includes(plainName(needle));
const sameName = (a, b) => plainName(a) === plainName(b);
const maybeSame = (a, b) => !a || !b || sameName(a, b);
const isRated = (b) => typeof b.rating === "number" && b.rating > 0;
const average = (rated) =>
  Math.round((rated.reduce((s, b) => s + b.rating, 0) / rated.length) * 10) /
  10;
const ratioOf = (b) =>
  b.dose_g > 0 && b.water_ml > 0 ? b.water_ml / b.dose_g : undefined;
const roundRatio = (r) => Math.round(r * 10) / 10;

function sameGrind(a, b) {
  const x = Number(a);
  const y = Number(b);
  return Number.isNaN(x) || Number.isNaN(y) ? sameName(a, b) : x === y;
}

// Which of grind (steep time for tea), temperature and ratio differ. A setting missing on either side is left out.
function settingChanges(from, to, tea = false) {
  const changes = [];
  if (
    tea &&
    from.brew_time_s &&
    to.brew_time_s &&
    Math.abs(from.brew_time_s - to.brew_time_s) > SAME_STEEP_S
  )
    changes.push({
      setting: "steep time",
      from: from.brew_time_s,
      to: to.brew_time_s,
    });
  if (
    !tea &&
    from.grind_size &&
    to.grind_size &&
    !sameGrind(from.grind_size, to.grind_size)
  )
    changes.push({
      setting: "grind",
      from: from.grind_size,
      to: to.grind_size,
    });
  if (
    from.temperature_c &&
    to.temperature_c &&
    Math.abs(from.temperature_c - to.temperature_c) > SAME_TEMPERATURE_C
  )
    changes.push({
      setting: "temperature",
      from: from.temperature_c,
      to: to.temperature_c,
    });
  const a = ratioOf(from);
  const b = ratioOf(to);
  if (a && b && Math.abs(a - b) > SAME_RATIO)
    changes.push({ setting: "ratio", from: roundRatio(a), to: roundRatio(b) });
  return changes;
}

function compareBrews(before, cup, tea) {
  const changed = settingChanges(before, cup, tea);
  const missing = [
    tea ? "brew_time_s" : "grind_size",
    "temperature_c",
    "dose_g",
    "water_ml",
  ].filter((k) => !before[k] || !cup[k]);
  const change =
    isRated(before) && isRated(cup)
      ? Math.round((cup.rating - before.rating) * 10) / 10
      : null;
  return {
    changed,
    settings_not_logged: missing,
    rating_change: change,
    result:
      change === null
        ? "unknown (not both rated)"
        : change > 0
          ? "better"
          : change < 0
            ? "worse"
            : "same",
    clear_test: changed.length === 1 && missing.length === 0,
  };
}

// Effects follow the usual extraction and strength model: finer, hotter or more water extracts more;
// less water per gram makes a stronger cup.
// Tea has no grind: a longer or shorter steep takes its place.
function nextChange(taste, cup, last, tea) {
  const needs = (key) =>
    new Set(taste.map((t) => TASTES[t][key]).filter(Boolean));
  const extraction = needs("extraction");
  const strength = needs("strength");
  if (strength.size > 1)
    throw new ToolProblem(
      "A cup can't be both thin and strong. Ask the owner which one fits.",
    );
  const s = [...strength][0] || 0;
  let options;
  let why;
  if (extraction.size > 1) {
    options = ["coarser"];
    why =
      "Under- and over-extracted tastes together usually mean uneven extraction. A little coarser evens out the flow; pour gently and level the bed too.";
  } else if (extraction.has(1)) {
    options = s < 0 ? ["more water", "finer", "hotter"] : ["finer", "hotter"];
    why =
      s < 0
        ? "Under-extracted and strong: more water extracts more and lightens the cup."
        : "Tastes under-extracted: it needs to give up more from the grounds.";
  } else if (extraction.has(-1)) {
    options =
      s > 0 ? ["less water", "coarser", "cooler"] : ["coarser", "cooler"];
    why =
      s > 0
        ? "Over-extracted and thin: less water extracts less and makes the cup stronger."
        : "Tastes over-extracted: it needs to give up less from the grounds.";
  } else {
    options = s > 0 ? ["less water", "finer"] : ["more water", "coarser"];
    why =
      s > 0
        ? "Weak without being sour or bitter: use less water for the same dose."
        : "Too strong without being sour or bitter: use more water for the same dose.";
  }
  if (tea) {
    options = options.map(
      (o) => ({ finer: "longer", coarser: "shorter" })[o] || o,
    );
    why = why
      .replace("from the grounds", "from the leaf")
      .replace(
        /usually mean uneven extraction\..*/,
        "often mean the leaf was steeped too long to make up for too little of it, or unevenly. Shorten the steep first.",
      );
  }
  const t = cup.temperature_c;
  const [coolest, hottest] = tea ? [60, 99] : [82, 97];
  options = options.filter(
    (o) =>
      !(o === "hotter" && t >= hottest) &&
      !(o === "cooler" && t && t <= coolest),
  );
  // Don't push further in a direction the owner just rated worse.
  const failed = last && last.clear_test && last.result === "worse";
  const isRepeat = (o) => {
    const c = last.changed[0];
    if (c.setting !== settingOf(o)) return false;
    const up = Number(c.to) > Number(c.from);
    return ["coarser", "longer", "hotter", "more water"].includes(o) ? up : !up;
  };
  const tried = failed ? options.find(isRepeat) : undefined;
  if (tried) options = options.filter((o) => o !== tried);
  if (!options.length)
    return {
      setting: null,
      why: `${why} But "${tried}" was just tried and rated worse, so go back to previous_brew and repeat it first.`,
      confidence: "low",
    };
  const pick = options[0];
  const setting = settingOf(pick);
  const out = {
    setting,
    direction: pick,
    ...targetFor(pick, cup, tea),
    keep_the_same: (tea
      ? ["leaf", "steep time", "temperature", "ratio", "number of steeps"]
      : ["dose", "grind", "temperature", "ratio", "pours"]
    ).filter((k) => k !== setting),
    why,
    if_that_fails: options[1] || null,
    confidence:
      extraction.size > 1 || (taste.length === 1 && taste[0] === "flat")
        ? "low"
        : "medium",
  };
  if (tried) out.skipped = `"${tried}" was the last change and rated worse.`;
  if (taste.includes("flat"))
    out.also_check = `Flat cups can also come from old ${tea ? "tea" : "beans"} or very soft or hard water, which no setting fixes.`;
  return out;
}

function settingOf(direction) {
  if (direction === "finer" || direction === "coarser") return "grind";
  if (direction === "longer" || direction === "shorter") return "steep time";
  if (direction === "hotter" || direction === "cooler") return "temperature";
  return "ratio";
}

function targetFor(direction, cup, tea) {
  if (settingOf(direction) === "steep time") {
    const s = cup.brew_time_s;
    if (!s) return { from: null, to: `about a fifth ${direction}` };
    return {
      from: s,
      to: Math.round(s * (direction === "longer" ? 1.2 : 0.8)),
    };
  }
  if (settingOf(direction) === "grind")
    return {
      from: cup.grind_size || null,
      to: `one small step ${direction} on this grinder`,
    };
  if (settingOf(direction) === "temperature") {
    const t = cup.temperature_c;
    const step = tea ? 5 : 2; // tea is brewed over a much wider range than coffee
    if (!t) return { from: null, to: `${step} °C ${direction}` };
    return {
      from: t,
      to:
        direction === "hotter" ? Math.min(t + step, tea ? 100 : 98) : t - step,
    };
  }
  const ratio = ratioOf(cup);
  // One step on a 1:16 coffee is about a sixteenth; tea ratios run from 1:15 to 1:100, so scale it.
  const step = tea ? (ratio || 0) * 0.15 : 1;
  if (!ratio)
    return {
      from: null,
      to: tea
        ? `about 15% ${direction}`
        : `about 1 g of water per gram of coffee ${direction === "more water" ? "more" : "less"}`,
    };
  const to = ratio + (direction === "more water" ? step : -step);
  return {
    from: `1:${roundRatio(ratio)}`,
    to: `1:${roundRatio(to)}`,
    water_ml: Math.round(to * cup.dose_g),
  };
}

function planProblems(brews) {
  const problems = [];
  brews.forEach((b, i) => {
    if (i === 0) return;
    const diffs = brews.slice(0, i).map((x) => settingChanges(x, b));
    if (diffs.some((d) => d.length === 0))
      problems.push(
        `brews[${i}]: too close to an earlier brew to tell apart. Change temperature by at least 1 °C or the ratio by at least 0.5, or change the grind.`,
      );
    else if (!diffs.some((d) => d.length === 1))
      problems.push(
        `brews[${i}]: changes more than one setting from every earlier brew. Change only grind, temperature or ratio.`,
      );
    if (b.dose_g !== brews[0].dose_g)
      problems.push(
        `brews[${i}].dose_g: keep the dose at ${brews[0].dose_g} g and change water_ml to change the ratio.`,
      );
  });
  return problems;
}

function describePlan(brews) {
  return brews.map((b, i) => {
    const out = { brew: i + 1, ...b, ratio: `1:${roundRatio(ratioOf(b))}` };
    if (i > 0) {
      const j = brews
        .slice(0, i)
        .findIndex((x) => settingChanges(x, b).length === 1);
      out.changes = {
        ...settingChanges(brews[j], b)[0],
        compared_with_brew: j + 1,
      };
    }
    return out;
  });
}

function pickWinner(steps) {
  const rated = steps.filter((s) => s.average_rating !== null);
  if (rated.length < 2)
    return {
      status: "not enough ratings",
      detail: "Needs ratings on at least two different planned brews.",
    };
  const top = Math.max(...rated.map((s) => s.average_rating));
  const best = rated.filter((s) => s.average_rating === top);
  const status =
    best.length > 1
      ? "tie"
      : rated.length === steps.length
        ? "winner"
        : "leading so far";
  return {
    status,
    brews: best.map((s) => s.brew),
    average_rating: top,
    rated_brews: rated.length,
  };
}

async function saveProposal(ctx, kind, idemKey, summary, envelope) {
  const existing = await ctx.env.DB.prepare(
    "SELECT * FROM proposals WHERE idem_key = ?1",
  )
    .bind(idemKey)
    .first();
  if (existing) {
    if (existing.kind !== kind)
      throw new ToolProblem(
        "That idempotency_key was already used for a different proposal. Use a new one.",
      );
    return proposalReply(
      existing.id,
      existing.status,
      existing.summary,
      existing.payload,
      true,
    );
  }
  const recent = await ctx.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM proposals WHERE created_at > ?1",
  )
    .bind(Date.now() - 3600000)
    .first();
  if (recent && recent.n >= MAX_PROPOSALS_PER_HOUR)
    throw new ToolProblem(
      "Too many proposals in the last hour. Try again later.",
    );
  const payload = await encodeHandoff(envelope);
  const id = randomCode(6);
  await ctx.env.DB.prepare(
    "INSERT INTO proposals (id, kind, idem_key, summary, payload, client, status, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'ready', ?7)",
  )
    .bind(
      id,
      kind,
      idemKey,
      summary.slice(0, 300),
      payload,
      ctx.client || "AI",
      Date.now(),
    )
    .run();
  return proposalReply(id, "ready", summary, payload, false);
}

function proposalReply(id, status, summary, payload, duplicate) {
  return {
    proposal_id: id,
    status,
    summary,
    duplicate,
    next: "Waiting in Flow State. The owner opens the app, reviews it and confirms. Nothing is saved before that.",
    tap_link: handoffLink(payload),
  };
}

function brewSummary(b) {
  const parts = [
    b.bean_name,
    b.method,
    b.dose_g !== undefined ? `${b.dose_g} g` : null,
    `${b.water_ml} ml`,
    b.temperature_c !== undefined ? `${b.temperature_c} °C` : null,
    b.grinder && b.grind_size ? `${b.grinder} @ ${b.grind_size}` : null,
  ];
  return parts.filter(Boolean).join(" · ");
}

function brewEnvelope(b, beanDetails) {
  const brew = {
    date: b.date ? new Date(b.date).toISOString() : new Date().toISOString(),
    waterIn: { value: b.water_ml, unit: "ml" },
    beverageOut: { value: b.beverage_g ?? 0, unit: "g" },
    brewTime: b.brew_time_s,
    preparationMethod: b.method.trim(),
  };
  if (Number.isNaN(new Date(brew.date).getTime()))
    throw new ToolProblem("brew.date isn't a real date.");
  if (b.dose_g !== undefined) {
    brew.doseIn = { value: b.dose_g, unit: "g" };
    if (b.dose_g > 0)
      brew.ratio = Math.round((b.water_ml / b.dose_g) * 10) / 10;
  }
  if (b.temperature_c !== undefined) brew.temperature = b.temperature_c;
  if (b.brewer_type) brew.preparationType = b.brewer_type;
  if (b.grind_size) brew.grindSize = b.grind_size.trim();
  if (b.grinder) brew.grinderName = b.grinder.trim();
  if (b.grinder_rpm !== undefined) brew.grinderRpm = b.grinder_rpm;
  if (b.bloom_time_s !== undefined) brew.bloomTime = b.bloom_time_s;
  if (b.first_drip_time_s !== undefined)
    brew.firstDripTime = b.first_drip_time_s;
  if (b.rating !== undefined && b.rating > 0) brew.rating = b.rating;
  const notes = [];
  if (b.note) notes.push(b.note.trim());
  if (Array.isArray(b.pours) && b.pours.length)
    notes.push("Pours: " + b.pours.map(pourText).join("; "));
  if (Array.isArray(b.infusions) && b.infusions.length)
    notes.push("Steeps: " + b.infusions.map(steepText).join("; "));
  if (notes.length) brew.note = notes.join("\n\n");
  const envelope = {
    v: 1,
    app: { name: "Flow State mailbox", version: VERSION },
    brew,
    imported: {
      source: "flowstate-mailbox",
      sourceName: "AI",
      schema: 1,
      params: { kind: "brew" },
    },
  };
  const beanName = (beanDetails && beanDetails.name) || b.bean_name;
  if (beanName)
    envelope.bean = handoffBean({ ...(beanDetails || {}), name: beanName });
  if (Array.isArray(b.pours) && b.pours.length)
    envelope.imported.params.pours = b.pours;
  if (Array.isArray(b.infusions) && b.infusions.length)
    envelope.imported.params.infusions = b.infusions;
  return envelope;
}

function steepText(p, i) {
  const parts = [
    `${p.steep_s} s`,
    p.water_g !== undefined ? `${p.water_g} g` : "",
    p.temperature_c !== undefined ? `${p.temperature_c} °C` : "",
  ].filter(Boolean);
  return `${i + 1}) ${parts.join(", ")}${p.note ? ` (${p.note.trim()})` : ""}`;
}

function pourText(p) {
  const at =
    p.start_s !== undefined
      ? `${Math.floor(p.start_s / 60)}:${String(Math.round(p.start_s % 60)).padStart(2, "0")} `
      : "";
  return `${at}${p.water_g} g${p.note ? ` (${p.note.trim()})` : ""}`;
}

// Human-readable, so it reads well in the bean's note in the app and in later chats.
function recipeText(r) {
  const head = [
    `Recommended recipe (${new Date().toISOString().slice(0, 10)}):`,
    r.method,
    `${r.dose_g} g : ${r.water_ml} g`,
    r.dose_g > 0 ? `(1:${(r.water_ml / r.dose_g).toFixed(1)})` : "",
    r.temperature_c !== undefined ? `${r.temperature_c} °C` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const lines = [head];
  if (r.grinder || r.grind_size)
    lines.push(
      `Grind: ${[r.grinder, r.grind_size].filter(Boolean).join(" @ ")}`,
    );
  if (r.bloom_time_s !== undefined) lines.push(`Bloom: ${r.bloom_time_s} s`);
  if (r.pours && r.pours.length)
    lines.push(
      "Pours: " +
        r.pours
          .map(
            (p) =>
              `${p.start_s !== undefined ? `${p.start_s}s ` : ""}${p.water_g} g${p.note ? ` (${p.note})` : ""}`,
          )
          .join(", "),
    );
  if (r.infusions && r.infusions.length)
    lines.push("Steeps: " + r.infusions.map(steepText).join("; "));
  if (r.target_brew_time_s !== undefined)
    lines.push(
      `Target time: ${Math.floor(r.target_brew_time_s / 60)}:${String(r.target_brew_time_s % 60).padStart(2, "0")}`,
    );
  if (r.why) lines.push(`Why: ${r.why}`);
  if (r.confidence) lines.push(`Confidence: ${r.confidence}`);
  return lines.join("\n");
}

function handoffBean(x) {
  const map = {
    name: "name",
    roaster: "roaster",
    roasting_date: "roastingDate",
    origin: "origin",
    region: "region",
    farm: "farm",
    farmer: "farmer",
    elevation: "elevation",
    process: "process",
    variety: "variety",
    aromatics: "aromatics",
    note: "note",
    decaffeinated: "decaffeinated",
    tea_type: "teaType",
  };
  const out = {};
  for (const [k, v] of Object.entries(map)) {
    if (x[k] === undefined || x[k] === null) continue;
    if (typeof x[k] === "string" && !x[k].trim()) continue;
    out[v] = typeof x[k] === "string" ? x[k].trim() : x[k];
  }
  return out;
}

// Beanconqueror brew-handoff codec: JSON, gzip, unpadded base64url (docs/brew-import-api.md).
async function encodeHandoff(envelope) {
  const bytes = new TextEncoder().encode(JSON.stringify(envelope));
  const gz = await new Response(
    new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip")),
  ).arrayBuffer();
  return b64url(new Uint8Array(gz));
}

function handoffLink(payload) {
  const params = [`len=${payload.length}`];
  for (let i = 0, n = 0; i < payload.length; i += LINK_CHUNK, n++)
    params.push(`shareBrew${n}=${payload.slice(i, i + LINK_CHUNK)}`);
  return `flowstate://ADD_BREW?${params.join("&")}`;
}

// ---------------------------------------------------------------- app API

async function handleApp(request, env, parts) {
  const [first, second, third] = parts;
  if (first === "pair") {
    if (request.method !== "POST") return plain(405, "POST only");
    const body = (await readJson(request, 5000)) || {};
    const result = await checkOwnerCode(env, request, body.owner_code);
    if (result === "locked")
      return json({ error: "Too many wrong codes. Wait 15 minutes." }, 429);
    if (result === "wrong")
      return json({ error: "That owner code isn't right." }, 401);
    const tokenValue = randomToken(32);
    const id = "d_" + randomToken(8);
    await env.DB.prepare(
      "INSERT INTO devices (id, token_hash, name, created_at) VALUES (?1, ?2, ?3, ?4)",
    )
      .bind(
        id,
        await sha256(tokenValue),
        String(body.device_name || "Flow State").slice(0, 60),
        Date.now(),
      )
      .run();
    return json({ device_id: id, device_token: tokenValue }, 201);
  }

  const t = bearer(request);
  const device = t
    ? await env.DB.prepare("SELECT id FROM devices WHERE token_hash = ?1")
        .bind(await sha256(t))
        .first()
    : null;
  if (!device)
    return json(
      {
        error: "This phone isn't paired. Pair it again in Flow State settings.",
      },
      401,
    );
  await env.DB.prepare("UPDATE devices SET last_seen = ?1 WHERE id = ?2")
    .bind(Date.now(), device.id)
    .run();
  await cleanup(env);

  if (first === "context" && !second && request.method === "PUT") {
    const raw = await request.text();
    if (raw.length > MAX_CONTEXT_BYTES)
      return json({ error: "Inventory snapshot is too large." }, 413);
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      return json({ error: "Send JSON." }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body))
      return json({ error: "Send a JSON object." }, 400);
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO context (id, body, updated_at) VALUES (1, ?1, ?2) ON CONFLICT(id) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at",
    )
      .bind(raw, now)
      .run();
    return json({ ok: true, updated_at: now });
  }
  if (first === "inbox" && !second && request.method === "GET") {
    const { results } = await env.DB.prepare(
      "SELECT * FROM proposals WHERE status = 'ready' ORDER BY created_at ASC LIMIT 20",
    ).all();
    return json({
      proposals: results.map((p) => ({
        proposal_id: p.id,
        ref: p.idem_key,
        kind: p.kind,
        summary: p.summary,
        from: p.client,
        sent_at: p.created_at,
        payload: p.payload,
      })),
    });
  }
  if (first === "proposals" && second && !third && request.method === "POST")
    return await decide(request, env, second);
  if (first === "ai-access" && !second && request.method === "DELETE") {
    await env.DB.batch(
      [
        "DELETE FROM tokens",
        "DELETE FROM auth_codes",
        "DELETE FROM clients",
        "DELETE FROM sessions",
      ].map((s) => env.DB.prepare(s)),
    );
    return json({
      ok: true,
      note: "Every AI app is signed out. Add the connector again to reconnect.",
    });
  }
  if (first === "device" && !second && request.method === "DELETE") {
    await env.DB.prepare("DELETE FROM devices WHERE id = ?1")
      .bind(device.id)
      .run();
    return json({ ok: true });
  }
  return json({ error: "Not found" }, 404);
}

async function decide(request, env, id) {
  const body = (await readJson(request, 2000)) || {};
  const next = body.status;
  const allowed = { ready: ["applied", "dismissed"] };
  const row = await env.DB.prepare(
    "SELECT id, status FROM proposals WHERE id = ?1",
  )
    .bind(String(id).toUpperCase())
    .first();
  if (!row) return json({ error: "No proposal with that ID." }, 404);
  if (!(allowed[row.status] || []).includes(next))
    return json(
      { error: `Can't mark a ${row.status} proposal as ${next}.` },
      409,
    );
  await env.DB.prepare(
    "UPDATE proposals SET status = ?1, decided_at = ?2 WHERE id = ?3",
  )
    .bind(next, Date.now(), row.id)
    .run();
  return json({ proposal_id: row.id, status: next });
}

// ---------------------------------------------------------------- validation (subset of JSON Schema used by TOOLS)

function validate(schema, value, path) {
  const at = path || "arguments";
  if (value === null) return [`${at}: can't be null.`];
  const type = schema.type;
  const problems = [];
  if (type === "object") {
    if (typeof value !== "object" || Array.isArray(value))
      return [`${at}: expected an object.`];
    for (const key of schema.required || [])
      if (value[key] === undefined)
        problems.push(`${join(path, key)}: missing. It is required.`);
    for (const key of Object.keys(value)) {
      const sub = schema.properties && schema.properties[key];
      if (!sub) {
        if (schema.additionalProperties === false)
          problems.push(
            `${join(path, key)}: not a field here. Allowed fields: ${Object.keys(schema.properties || {}).join(", ") || "none"}.`,
          );
        continue;
      }
      if (value[key] === undefined) continue;
      problems.push(...validate(sub, value[key], join(path, key)));
    }
    return problems;
  }
  if (type === "array") {
    if (!Array.isArray(value)) return [`${at}: expected a list.`];
    if (schema.minItems !== undefined && value.length < schema.minItems)
      problems.push(`${at}: at least ${schema.minItems} items.`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems)
      problems.push(`${at}: at most ${schema.maxItems} items.`);
    value
      .slice(0, 60)
      .forEach((v, i) =>
        problems.push(...validate(schema.items, v, `${at}[${i}]`)),
      );
    return problems;
  }
  if (type === "string") {
    if (typeof value !== "string") return [`${at}: expected text.`];
    if (
      schema.minLength !== undefined &&
      value.trim().length < schema.minLength
    )
      problems.push(`${at}: can't be empty.`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength)
      problems.push(
        `${at}: at most ${schema.maxLength} characters (you sent ${value.length}).`,
      );
    if (schema.enum && !schema.enum.includes(value))
      problems.push(
        `${at}: "${value}" isn't allowed. Use one of: ${schema.enum.join(", ")}.`,
      );
    if (schema.pattern && !new RegExp(schema.pattern).test(value))
      problems.push(`${at}: "${value}" isn't in the expected format.`);
    return problems;
  }
  if (type === "number" || type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value))
      return [`${at}: expected a number.`];
    if (type === "integer" && !Number.isInteger(value))
      return [`${at}: expected a whole number.`];
    if (schema.minimum !== undefined && value < schema.minimum)
      problems.push(`${at}: at least ${schema.minimum}.`);
    if (schema.maximum !== undefined && value > schema.maximum)
      problems.push(`${at}: at most ${schema.maximum}.`);
    return problems;
  }
  if (type === "boolean")
    return typeof value === "boolean" ? [] : [`${at}: expected true or false.`];
  return problems;
}

function join(path, key) {
  return path ? `${path}.${key}` : key;
}

function formatProblems(problems) {
  const shown = problems.slice(0, 10);
  const more =
    problems.length > shown.length
      ? `\n(${problems.length - shown.length} more like these.)`
      : "";
  return `Not saved. Fix ${problems.length === 1 ? "this" : "these"} and call again:\n- ${shown.join("\n- ")}${more}`;
}

// ---------------------------------------------------------------- helpers

async function readJson(request, limit) {
  const raw = await request.text();
  if (raw.length > limit) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function plain(status, message) {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...extra,
    },
  });
}

function esc(s) {
  return String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
}

function page(title, body, status = 200) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:0 auto;padding:24px 16px;background:Canvas;color:CanvasText}
input[type=password]{width:100%;box-sizing:border-box;font:inherit;padding:10px;margin-top:4px}button{font:inherit;padding:10px 18px;border-radius:8px;border:0;background:#2563eb;color:#fff}
button.secondary{background:transparent;color:inherit;border:1px solid #8888}.err{color:#c0392b;font-weight:600}pre{white-space:pre-wrap;background:#8881;padding:12px;border-radius:8px}</style></head>
<body><h1>${esc(title)}</h1>${body}</body></html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function statusPage(env, url) {
  const db = Boolean(env.DB);
  const owner = ownerCodeOk(env);
  const row = (ok, label, note) =>
    `<li>${ok ? "✅" : "⬜"} ${esc(label)}${note ? `: ${esc(note)}` : ""}</li>`;
  return page(
    NAME,
    `<ul>${row(db, "Database connected as DB")}${row(owner, "OWNER_CODE secret set", owner ? "" : "12 or more characters")}</ul>
<p>Connector address for Claude or ChatGPT: <code>${esc(url.origin)}/mcp</code></p>
<p>Mailbox address for Flow State (Settings &gt; AI mailbox): <code>${esc(url.origin)}</code></p>`,
  );
}
