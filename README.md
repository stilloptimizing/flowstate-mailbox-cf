# Flow State AI mailbox (UAX)

The server half of [Flow State](https://github.com/stilloptimizing/flow-state) (private app repo).

A single-file Cloudflare Worker (`worker.js`, no dependencies, no build step) that lets
Claude or ChatGPT read your coffee inventory and send brews and new beans to Flow State.
It is the ATLAS mailbox pattern (stilloptimizing/ATLAS `mailbox/`), with coffee and tea tools.

- `/mcp`: MCP server for Claude and ChatGPT. OAuth 2.1 with dynamic client registration and
  PKCE (S256); you approve each AI app once with your `OWNER_CODE`.
- `/app/*`: JSON API for the Flow State phone app, locked by a device token from pairing.
- It never writes to the app. Every proposal is a Beanconqueror brew-handoff envelope
  (`docs/brew-import-api.md`): the app decodes it with upstream's validator and asks before
  saving. Tokens and codes are stored only as SHA-256 hashes. Proposals are deleted after 30 days.

## Tools

| Tool                  | What it does                                                                                                                                                                                                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_coffee_context`  | Beans (not finished), grinders, brewers, water, recent brews with ratings, as last uploaded by the phone. Optional `bean_name` filter.                                                                                                                                          |
| `propose_brew`        | One brew: method, water, time required; dose, bean, grinder + setting, temperature, bloom, pours, rating, notes optional. Returns a proposal ID and a `flowstate://ADD_BREW` tap link.                                                                                          |
| `propose_bean`        | A new bag: name plus roaster, origin, process, variety, roast date, tasting notes, and optionally the recommended starting recipe (saved in the bean's note).                                                                                                                   |
| `search_brews`        | Read-only search over the whole uploaded brew history: bean, method, grinder, note text, similar coffees (roaster, origin, process, variety, including finished bags), minimum rating, date range; sort by rating, newest or oldest. Returns matches, count and average rating. |
| `fix_cup`             | Read-only. Taste words (sour, bitter, thin...) in, ONE setting to change next out (grind, temperature or ratio), plus a comparison with the cup before it on the same bean, brewer and grinder. Doesn't repeat a change that was just rated worse.                              |
| `plan_dial_in`        | Saves a 3 to 4 brew plan for one bag, each brew changing exactly one setting. Refuses plans that change two at once. Kept in the mailbox for 180 days; nothing changes in the app.                                                                                              |
| `check_dial_in`       | Read-only. Matches logged brews to the plan by their settings: what's done, what's next, and which brew leads on the owner's ratings.                                                                                                                                           |
| `get_proposal_status` | Whether you applied or dismissed it.                                                                                                                                                                                                                                            |

## Tea

Tea is its own category. The phone uploads `teas`, `past_teas` and `tea_brews` beside the coffee lists, and `search_brews`
takes `drink: tea`. `propose_bean` with a `tea_type` adds a tea; recipes and brews can list each steep in `infusions`.
`fix_cup` suggests steep time instead of grind for tea. Dial-in plans are for coffee only. Saving a tea needs a Flow State
app version with the Tea tab; an older app would save it as a coffee bean.

## Phone flow

1. Flow State > menu > **AI mailbox**: enter the mailbox address and owner code, tap **Pair**.
2. The app uploads your inventory now, and again whenever it opens or resumes.
3. When the AI sends something, opening the app asks "Review it now?". **Review and save**
   runs the normal brew import (with its "create this bean/grinder/brewer?" prompts).
4. Or tap the link the AI shows in the chat: it opens the same import directly. The app
   notices that the inbox copy was already imported and closes it.

## Setup in Cloudflare (once)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/stilloptimizing/flowstate-mailbox)

Cloudflare creates the Worker and its D1
database, and asks for `OWNER_CODE` (a passphrase of 12+ characters). Then open the Worker's
URL: the status page shows two green checks and the connector address.

Connect your AIs: Claude: Settings > Connectors > Add custom connector, paste
`https://<worker>/mcp`, sign in with the owner code. ChatGPT: add the same address as a
custom connector (Developer mode), sign in the same way.

Without the button: `npx wrangler deploy` (creates the database), then
`npx wrangler secret put OWNER_CODE`.

## Updating the deployed Worker

The Deploy button copied this repo to `flowstate-mailbox-cf` in the owner's GitHub and connected it to Workers
Builds, so a push to that copy's `main` redeploys the Worker. Database tables are created by the Worker itself
(`CREATE TABLE IF NOT EXISTS`), and Wrangler reuses the database it created on the first deploy, so code updates
need no Cloudflare dashboard visit. Only a new secret or binding would; none is planned.

## Local checks (made-up data only)

```sh
npm ci
echo 'OWNER_CODE=local-owner-code-0123456789' > .dev.vars
npx wrangler dev --local --port 8787 --ip 127.0.0.1   # terminal 1
node test/mailbox-test.mjs                              # terminal 2: expect "84 checks passed, 0 failed"
```

Run the test only against a local Worker. Delete `.wrangler/` to start from an empty database.
