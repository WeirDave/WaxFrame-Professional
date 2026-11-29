# waxframe-pricing — Cloudflare Worker

Serves the pricing data behind [`ai-api-pricing.html`](../../ai-api-pricing.html). Reads from Cloudflare KV so pricing can be refreshed without a Worker redeploy or a site rebuild.

**Endpoint:** `https://waxframe-pricing.weirdave.workers.dev/api/pricing`

**Schema (v3, since v3.63.437):** see [`data/pricing-seed.json`](data/pricing-seed.json). Each provider carries a `defaultModel` pointer plus a `models[]` array — every model WaxFrame curates for that provider in [`js/provider-catalog.js`](../../js/provider-catalog.js)'s `fallback` lists, not just the one shown in the page's Defaults table. A model with no verified price yet still gets a row, `status: "needs-verification"` — it's tracked, not silently absent. `tools/check-pricing-coverage.mjs` (run as part of `tools/release-check.mjs`) fails the release gate if the seed and the catalog drift out of sync.

---

## One-time setup

```sh
cd tools/pricing-worker

# 1. Install wrangler if needed
npm install -g wrangler
wrangler login

# 2. Create the KV namespace
wrangler kv namespace create PRICING_DATA
# Copy the returned id and paste it into wrangler.toml replacing REPLACE_ME_WITH_KV_NAMESPACE_ID

# 3. Seed the KV with current pricing
wrangler kv key put --binding=PRICING_DATA latest --path=data/pricing-seed.json --remote

# 4. Deploy the Worker
wrangler deploy
```

After deploy: `curl https://waxframe-pricing.weirdave.workers.dev/api/pricing` should return the seed JSON.

---

## Updating pricing later

Just edit `data/pricing-seed.json` (or hand-author a new JSON if you prefer), then:

```sh
cd tools/pricing-worker
wrangler kv key put --binding=PRICING_DATA latest --path=data/pricing-seed.json --remote
```

No Worker redeploy needed. The page picks up the new data on its next fetch (Cloudflare cache TTL is 1 hour).

Bump the `lastUpdated` field in the JSON so the page displays the new timestamp.

**Applying a scheduled-refresh proposal** (a `needs-review` row from the run log — see "Review-before-publish" below) is the same manual step: edit the specific model's `inputPerM`/`outputPerM`/`contextWindow`/`maxOutput`/`sourceUrl`/`verifiedAt`/`status` in `data/pricing-seed.json` to match the reviewed proposal, then push with the command above. There's no separate approval/promotion tooling — the run log already carries everything needed (requested model, confirmed model, old/proposed prices, source, timestamp) to make that edit by hand.

**Applying a proposal means editing the seed AND pushing it — and the seed can be the wrong half.** On 2026-09-06 a proposal for `ministral-8b-latest` ($0.15/$0.15 → $0.10/$0.10, cited to `mistral.ai/news/ministraux/`) was applied to `data/pricing-seed.json` and never pushed to KV. That left the seed at $0.10 and KV at $0.15 for two weeks, with no symptom anywhere: the live page reads KV, so it kept serving the correct number, and the only visible trace was the 2026-09-20 run re-proposing the identical change and reporting "was $0.15/$0.15" against a seed that said $0.10.

Two things follow. `js/pricing-renderer.js`'s `FALLBACK_DATA` is generated from the **seed**, so during that window the page's offline fallback carried a price the live path did not — the drift was one Worker outage away from being visible. And when a run log's "was $X" disagrees with the seed, **the seed is not automatically the stale one** — here KV was right and the seed carried the bad proposal, so pushing the seed would have introduced the bug rather than fixed it. Reconcile against the provider's own pricing page before pushing either way:

```sh
curl -s "https://waxframe-pricing.weirdave.workers.dev/api/pricing" | python3 -m json.tool > live.json
# diff live.json against data/pricing-seed.json — any disagreement is a bug in one of them
```

**And the drift is wider than one price — it is the model roster.** A full reconcile on 2026-09-20 followed the consequence through. `wrangler kv key put --path=data/pricing-seed.json` writes the **whole seed**, so a push that never ran holds back everything in it, not just the row that prompted the look. Working backwards from the one known fact — KV still reported `$0.15/$0.15` for `ministral-8b-latest`, a value the seed abandoned on 2026-09-06 — no full-seed push can have landed since. Two commits in that window changed which models exist:

| commit | change to the roster |
|---|---|
| `v3.63.497` (09-14) | `deepseek-v4-flash` renamed to `deepseek-flash`, repriced to $0.15/$0.60 |
| `v3.63.500` (09-14) | `command-a-plus-05-2026` and `command-r7b-12-2024` added |

**The weekly scheduled run cannot repair any of that.** `refreshPricing()` maps over the `providers[].models[]` it finds in KV — it refreshes rows, and never adds, renames or removes one. So if no push landed, KV is still serving the old DeepSeek model id at the old price and is missing both new Cohere rows, and the weekly run has been dutifully researching a `deepseek-v4-flash` that no longer exists anywhere else in the codebase.

**A stale DeepSeek row misprices, it does not break.** Confirmed against DeepSeek's own Models & Pricing page on 2026-09-20: `deepseek-v4-flash` is a *legacy alias* that is still accepted, served by DeepSeek-V4.1-Flash and billed at the Flash price. So if KV is still serving the old id, calls keep working and are charged $0.15/$0.60 — the damage is confined to the page displaying the retired model's old, higher number. Worth knowing before treating the roster drift as urgent: it is a pricing-accuracy bug, not an outage.

**The two-second test, needing no tooling:** open the pricing page and look at DeepSeek's model id. `deepseek-flash` means the pushes landed and only `ministral` was odd; `deepseek-v4-flash` means they did not, and Cohere will show three models instead of five.

**Which way to push, once you know.** This is the part worth getting right, because the honest answer changed inside a single release. While the seed carried the bad `$0.10` Ministral value, pushing it would have put that live — so "don't push" was correct. With the seed corrected it inverts: the seed is now the better copy in every row, and a push is what repairs the roster. Reconcile first, push second, and confirm with the `lastUpdated` check below.

**Verify the push actually landed** — don't trust the local edit alone:

```sh
curl -s "https://waxframe-pricing.weirdave.workers.dev/api/pricing?cachebust=$(date +%s)" | grep lastUpdated
```

Confirm the returned `lastUpdated` matches what you just set. v3.63.251 (2026-06-10) edited this seed file correctly but the `wrangler kv key put --remote` step silently never ran — the live page kept serving 6-week-old pricing data with no visible failure (the fetch still succeeded, so the "stale fallback" banner never triggered) until v3.63.411 caught it. This one curl check would have caught that immediately.

---

## Page fallback behavior

`ai-api-pricing.html`'s renderer (`js/pricing-renderer.js`) ships an embedded copy of the pricing JSON as `FALLBACK_DATA`. If the Worker is unreachable, the fetch fails, the page falls back to the embedded data, and shows a small "live service unreachable" banner. The site never breaks — worst case it shows slightly stale data.

**v3.63.437 — `FALLBACK_DATA` is generated, not hand-pasted.** The old process (paste the new seed JSON into the renderer by hand on the next release) was a real drift risk — two copies of the same data, kept in sync only by a code comment asking maintainers to remember. Now:

1. Update `data/pricing-seed.json`
2. `node tools/generate-pricing-fallback.mjs` — regenerates `FALLBACK_DATA` in `js/pricing-renderer.js` from the seed. Structurally impossible to forget one half of the update; run it as part of any release that touches pricing.
3. `wrangler kv key put ... --remote` (this updates KV; live page picks up within 1 hr)

---

## Derived fields in the seed

`estPerRound` is computed from `inputPerM`/`outputPerM` and `tokensPerRound`, but it is **stored**, not computed at render time — so a price edit that forgets it leaves a stale number behind. It is not cosmetic: `js/pricing-renderer.js` sorts the table by it (`var sortColumn = 'estPerRound'`) and draws the "cheapest" recommendation from it.

The 2026-09-20 reconcile found exactly that. `v3.63.497` repriced `deepseek-flash` from $0.22/$0.60 to $0.15/$0.60 and moved `estPerRound` 0.002 → 0.001, when the new price works out to 0.002 — halving the displayed per-round cost of the one provider already tagged `cheapest`, and floating it to the top of the ranking it was being judged on.

`tools/check-pricing-coverage.mjs` now recomputes it for every priced row. The expected value is round-half-up to 3dp, floored at 0.001 so a paid model never displays as "$0.000/round"; that rule reproduces all 36 priced rows exactly, so it is checked for equality rather than with a tolerance — a tolerance loose enough to absorb the rounding would have been loose enough to absorb the defect.

---

## CORS

Worker returns `Access-Control-Allow-Origin: *` so any origin can fetch the JSON. That's fine because the data is public — there's nothing to protect.

---

## Scheduled auto-refresh (v3.63.412+)

> **Since v3.63.582, prices for DeepSeek, xAI, OpenAI, Anthropic and Google are read off the provider's page by code, and since v3.63.592 so are Together AI and Perplexity, and since v3.63.597 Mistral, and since the Cohere parser Cohere** (see "Price parsers" below). Every provider the seed tracks now has a parser, so the Perplexity Sonar lookup described in this section is the fallback for a provider added later without one.

The Worker no longer relies purely on someone remembering to run `wrangler kv key put`. A weekly Cloudflare cron trigger calls a `scheduled()` handler in `src/index.js` that asks Perplexity Sonar (web-grounded, so it's anchored to a live search rather than the model's training-data recall) for each tracked model's current `inputPerM` and `outputPerM` — the actual price, which is the entire point of this feature — plus `contextWindow`/`maxOutput` on a best-effort basis.

**v3.63.437 — every curated model, not just each provider's default.** Pre-v3.63.437 this looped over one row per provider (~10 research calls/week). Now it loops over every model in every provider's `models[]` array (~38 calls/week) with a small concurrency cap (`RESEARCH_CONCURRENCY = 4` in `src/index.js`) instead of firing all of them at once.

**Scope is deliberately narrow.** Only pricing numbers auto-refresh, and even then only by *proposing* — see "Review-before-publish" below. Everything else — `rateLimitNotes`, `recommendationNote`, `billingUrl`, `freeTier`, `tier1Rpm`/`tier1Tpm`, the model id itself, and which models are tracked at all — stays hand-curated (the last one is enforced by `tools/check-pricing-coverage.mjs` against `js/provider-catalog.js`, not by the scheduled run). Update those the same way as before (`wrangler kv key put`), same as any other manual pricing pass.

**Schedule:** Sundays 12:00 UTC. Cloudflare's cron day-of-week field counts `1` as Sunday, not Monday — verify the actual schedule in the dashboard rather than trusting the cron string's apparent meaning if you ever change it (`Workers & Pages → waxframe-pricing → Settings → Trigger events` shows the real "Next" run and the plain-English schedule description).

### Validation (v3.63.413)

A real dry-run test caught a gap in the original design: requiring `inputPerM`/`outputPerM`/`contextWindow`/`maxOutput` all to be present and well-formed let a *fully-formed but wrong* answer through — Perplexity once returned a complete, validating price for Mistral that was actually a different model tier, confirmed wrong against Mistral's own pricing page. And in practice, requiring all four fields meant the feature almost never successfully updated anything, since Perplexity frequently can't confirm `maxOutput` specifically even when the price is solid. Current design:

- **Price fields are hard-required.** `inputPerM`/`outputPerM` must both be valid numbers or the whole response is rejected (old values kept).
- **`contextWindow`/`maxOutput` are independently optional, and a stored value is never replaced.** If Perplexity can't confirm one, the price update still goes ahead. If the model already has a value, the refresh keeps it even when Perplexity returns a different one — these two figures are checked against provider documentation by hand, and Perplexity's answer is the weaker source (the 2026-10-04 run turned `gpt-5.5` 1.05M into 1M, `gemini-3.5-flash` 64K into 65K and `grok-4.20-0309-reasoning` 1M into 200K). The refresh only fills a field that is still empty; changing one is an edit to `data/pricing-seed.json`, pushed like any other.
- **Source citation required.** The prompt requires a `source` URL; rejected unless it is an `https` URL whose hostname matches the provider's own official domain (`SOURCE_DOMAINS` in `src/index.js`) — catches a wrong-page/wrong-tier answer even when the price value itself looks plausible. The Gemini rows list Google's own hosts (`google.dev`, `aistudio.google.com`, `cloud.google.com`, `developers.google.com`) rather than all of `google.com`, which would also admit user-content hosts such as `sites.google.com` and `docs.google.com`. The corroboration fetch follows redirects by hand and re-applies the same rule to every hop.
- **Outbound calls are bounded.** Page fetches time out after 15 s and are refused past 4 MB; the corroboration fetch after 15 s and 2 MB; the Perplexity call after 60 s (grounded answers are slow) and 1 MB.
- **A manual edit during a run is not overwritten.** The run reads `latest` at the start and again just before writing. If it changed in between, only the rows this run changed are applied to the newer copy (a hand-edited row keeps its value), the run log entry gets a `note`, and the alert email says so; if the newer copy cannot be parsed the run writes nothing. `previous` only moves when something other than a `verifiedAt` stamp changed, so it keeps meaning "before the last real change".
- **`/api/refresh`, `/api/prices` and `/api/roster` compare the bearer token in constant time.**

None of this is a guarantee of correctness — it catches the *big, obvious* failure modes (bad source, malformed response), not a subtle misread that lands on a plausible, correctly-sourced, but still-wrong number. The run log and email alerts (below) are the backstop for that residual risk, not redundant belt-and-suspenders.

### Model-version confirmation (v3.63.421)

A scheduled run once returned a fully-formed, correctly-sourced, *plausible* price for `claude-sonnet-4-6` that was actually `claude-sonnet-5`'s introductory rate — a different model, ~33% off on each field, under the (then-existing) 40%-delta auto-apply threshold, so it auto-applied with no flag. The live page quoted the wrong Claude price for weeks before it was caught by manual reconciliation, not by any guardrail.

Fix: the prompt now requires a `confirmedModel` field — the exact model name/version as it literally appears next to the price on the source page — and explicitly warns about introductory/promotional rates and sibling model-family tiers (mini/nano/pro/flash/version-number siblings). `researchModel()` rejects any response missing that field, same rejection path as a missing price. This doesn't string-match `confirmedModel` against the requested model id — naming conventions vary too much across providers (`gpt-5.5` vs `gpt-4.1-mini` vs `mistral-large-latest`) to do that reliably — it just refuses to auto-apply a price Sonar wasn't willing to explicitly attribute to a specific version.

**This reduces the risk of a version mix-up; it doesn't eliminate it** — `confirmedModel` is still never compared against the requested model id, just required to be non-empty. That gap, plus the fact the old 40%-delta gate would auto-apply anything under the threshold (exactly the shape the Sonnet mix-up took), is what "Review-before-publish" below closes.

### Review-before-publish (v3.63.437)

**Every changed or first-time price is now held for human review — no auto-apply threshold at all, regardless of how small the delta is.** The old design auto-applied any price move under 40% and only *held* (flagged) larger swings; that's precisely the gap the Sonnet mix-up fell through. Current design:

- **Unchanged, already-verified price** → silently confirmed. Only `verifiedAt` refreshes in KV, plus `contextWindow`/`maxOutput` when those are still empty. Nothing to review.
- **Changed price, or a first-ever price for a `needs-verification` model** → held. The live model row in KV is **not touched** — old value (or `needs-verification`/null) stays exactly as it was. The proposal (requested model, `confirmedModel`, old/proposed `inputPerM`+`outputPerM`, source URL, timestamp) is recorded as a structured entry in the run log and surfaced in the alert email, with status `needs-review`.
- **Failed research call** (bad source, unparseable, missing `confirmedModel`, HTTP error) → `retained`, same as before — old value untouched, no email unless this row was healthy last run and just started failing (a regression signal).

Applying a `needs-review` proposal is a manual step — see "Applying a scheduled-refresh proposal" above. No candidate/promotion KV service was built for this; the run log already carries everything needed to review and apply a proposal by hand, and this data has never been high-enough-stakes (a public reference page, not a billing system) to justify more machinery than that.

The decision logic above lives in `decideModelUpdate()` in `src/index.js`, exported and covered by `tools/pricing-worker/test-refresh-logic.mjs` (pure-function tests, no KV/network — run as part of `tools/release-check.mjs`).

### Model-attribution and source-kind guards (Build 20260920-001)

Two held proposals in the 2026-09-20 run were both wrong, in two different ways, and both ways were already written down above as known residual gaps. This closes each one.

**A confirmedModel is now compared against the model that was asked for.** The v3.63.421 note above says plainly that `confirmedModel` is "never compared against the requested model id, just required to be non-empty". That gap has now produced three bad proposals: `claude-sonnet-4-6` answered with `claude-sonnet-5`'s introductory rate, `ministral-8b-latest` answered with its 3B sibling's price, and the 2026-09-20 run proposing $2/$8 for `sonar-reasoning` off the row for **Sonar Reasoning Pro** — a model this seed already tracks separately at exactly $2/$8.

A full string match is what the earlier note correctly ruled out; `mistral-large-latest` and "Mistral Large 3" are the same model written two ways. `modelAttributionMismatch()` compares only the small set of tokens that distinguish *siblings*:

- **tier words** (`pro`, `mini`, `nano`, `lite`, `flash`, `turbo`, `plus`, `sonnet`/`opus`/`haiku`, …) — flagged when one side carries one the other does not. That asymmetry is the whole signature of a sibling-row mix-up.
- **parameter sizes** (8B vs 3B) — flagged only when both sides name one and they disagree.
- **version numbers** (4.6 vs 5) — flagged only when both sides name one and neither is a prefix of the other, so "Grok 4.20 Reasoning" still matches `grok-4.20-0309-reasoning` and a bare "Mistral Large" never fires.

A flagged row is **still held, still recorded in full, and still emailed** — nothing is dropped. The only thing that changes is what the reviewer is told: status `model-mismatch` instead of `needs-review`, and an alert line leading `MODEL MISMATCH` instead of `NEEDS REVIEW`. That distinction is the whole value; a mismatched proposal is otherwise indistinguishable from a real price move, which is how the Sonnet one got applied. These rows deliberately skip source corroboration — the proposed number *is* on the cited page, on the sibling's row, so a corroboration pass would come back green about the one thing already known to be wrong.

The token lists are checked in `test-refresh-logic.mjs` against every model id currently in the seed paired with the way a provider page plausibly writes it. **A guard that fires on the normal case is worse than no guard**, so adding a tier word means re-running that test, not just appending to the set.

**A source must now be the right *kind* of page, not just the right domain.** `isTrustedSource` only ever checked the hostname, so a provider's own announcement post passed — and an announcement post is a dated snapshot, not a current price list. `https://mistral.ai/news/ministraux/` is the Ministral launch announcement and still quotes the launch price; a run applied its $0.10 figure over the then-current $0.15 on 2026-09-06, and the 2026-09-20 run re-proposed the same change off the same page. Source corroboration could never catch this — the number genuinely *is* on the page.

`SOURCE_PATH_DENY` rejects a URL whose path contains a `news`, `blog`, `newsroom`, `press`, `announcements` or `changelog` segment. `buildResearchPrompt` already tells Sonar not to cite a news article; this is the same requirement enforced rather than requested. The list is deliberately short and specific — a `pricing`, `docs` or `console` path is the normal shape, and no source URL in the seed hits any of it. A rejected source is an ordinary `retained` row: the old value stays live and the run log says why.

**One consequence worth knowing:** if a provider ever publishes pricing *only* in a blog post, that model will retain its old value indefinitely and quietly. The run log shows it as retained every week, so it is visible rather than silent — but the fix then is to widen `SOURCE_DOMAINS`/`SOURCE_PATH_DENY` deliberately for that provider, not to assume the check is broken.

### Model roster check (v3.63.576)

The pricing refresh above only ever refreshes rows it already has — it never adds, renames or removes one. Three drifts in 2026-09/10 were therefore found by hand: Perplexity's `sonar-reasoning` (retired 2025-12-15, failing quietly for months), xAI's `grok-4.7` (a new flagship while the default was a generation behind) and Google's `gemini-3.8-flash` (3.5 Flash dropped from the pricing page). `src/roster.js` closes that gap by asking each provider's own **model-list endpoint** which models exist, using an API key held as a Worker secret, and comparing the answer with the seed. No language model reads a web page anywhere in it.

It runs in the same Sunday cron as the pricing refresh (independently — neither can take the other down) and on demand. It **only reports**; it never edits the seed, KV pricing data or the app's catalog.

| Line in the email / status page | Meaning | Repeats? |
|---|---|---|
| `ROSTER MISSING` | A tracked model is not in the provider's current list — retired or renamed | Every run, until the seed is fixed |
| `ROSTER NEW` | A chat-style model appeared since the last run and is not tracked | Once |
| `ROSTER BASELINE` | First successful run for a provider: how many models it lists, and the 12 newest-looking untracked ones (the full list is on the status page) | Once |
| `ROSTER ERROR` | The list request failed or the response was not the documented shape | When it starts, not weekly |

**Setup — one secret per provider, all optional.** A provider with no key is skipped silently, and the status page shows it as "not checked". Run from `tools/pricing-worker/`:

```sh
npx wrangler secret put ROSTER_KEY_CLAUDE     # Anthropic
npx wrangler secret put ROSTER_KEY_CHATGPT    # OpenAI
npx wrangler secret put ROSTER_KEY_GEMINI     # Google AI Studio
npx wrangler secret put ROSTER_KEY_GROK       # xAI
npx wrangler secret put ROSTER_KEY_MISTRAL
npx wrangler secret put ROSTER_KEY_DEEPSEEK
npx wrangler secret put ROSTER_KEY_COHERE
npx wrangler secret put ROSTER_KEY_TOGETHER
```

Use a key made for this and, where the provider offers one, with a spending limit: the Worker only calls the free model-list endpoints, but a Worker secret is still a stored credential. Keys are sent in request headers only (never in a URL), and no error message, email or status-page line ever contains one.

**Prove a new key without waiting for Sunday:**

```sh
curl -s -X POST https://waxframe-pricing.weirdave.workers.dev/api/roster -H "Authorization: Bearer <REFRESH_TOKEN>"
```

That is the same token as `/api/refresh`. Every run stores each provider's full list of untracked chat-style models, newest first, and the status page shows it under a "chat-style models not tracked" fold-out per provider (Together AI is the exception: its list is mostly third-party models, so none is kept). The first run per provider emails a `ROSTER BASELINE` line listing the models the seed does not track; read it once to confirm the provider's response parsed sensibly, then act on anything it names.

**What it cannot see.**
- **A retired model that is still listed or routed.** Google keeps answering for `gemini-3.5-flash` by routing it to `gemini-3.6-flash`, so it is not reported MISSING; the successor shows up as NEW instead.
- **Perplexity.** It has no model-list endpoint the app can rely on (see `js/provider-catalog.js`, `perplexity-self`), so it is not covered.
- **Prices.** Most list endpoints (OpenAI, Anthropic, Gemini) carry none. This checks which models exist, not what they cost.
- **Together AI** is checked for MISSING and ERROR only; its list is mostly third-party open models, so NEW would be weekly noise.

**Response shapes are the providers' documented ones, not captured from live calls** — the author had no provider keys when this was written. The first real run is the proof for each provider. An unreadable response is reported as `ROSTER ERROR` and is never read as an empty roster, so a wrong guess about a shape costs one email, not a flood of false MISSING lines.

Tests: `node tools/pricing-worker/test-roster.mjs` (offline; part of `tools/release-check.mjs`).

### Price parsers (v3.63.582)

**Prices for nine providers are now read off the provider's own pricing page by code, not by Perplexity Sonar.** Every bad proposal of 2026-09/10 was Sonar misreading a correct page: DeepSeek's two-column table read from the wrong column (twice), another Gemini model's price attributed to `gemini-3.5-flash`, a price taken off the wrong row. `src/prices.js` addresses a row or column by the model's id, so it either finds the model and reads that model's cells, or reports the model is not on the page.

| Provider | Source page | How it is read |
|---|---|---|
| DeepSeek | `api-docs.deepseek.com/quick_start/pricing/` (trailing slash required: without it the static host can answer with the Quick Start page, which has no price table) | the column is chosen from the `MODEL` header by id; the off-peak row is read for that column; exactly one price per column or nothing is read |
| xAI | `docs.x.ai/developers/models` | the model list embedded in the page as JSON; prices are in 1/10,000 of a dollar; the same model is listed once per region cluster and a regional cluster can charge more, so the lowest (standard) rate is read and the note says when they differ |
| OpenAI | `developers.openai.com/api/docs/pricing` | the table data the page embeds (`TextTokenPricingTables` islands), Standard tier only and not the side tables such as Cyber; the Batch, Flex, Fast and Ultrafast tables repeat every model at other prices and are skipped. A row is input, cached input, (cache write,) output, so output is the last cell, and a read is refused if it is below input. A long-context label (`gpt-5.5 (<272K context length)`) is the short-context rate. The page text is only the fallback: the page now draws just the newest rows, with output before cached input |
| Anthropic | `platform.claude.com/docs/en/about-claude/pricing` | rows are keyed by display name (`claude-sonnet-5-5` is "Claude Sonnet 5.5"), with a boundary so "Claude Opus 5" never matches "Claude Opus 5.5"; a model priced in tiers by prompt size (Haiku 5.5) reads the lower tier and says so |
| Together AI | `docs.together.ai/docs/serverless/models.md` | the Markdown version of the docs page; rows are keyed by the `API model string` column and the prices are found by header name (`Input pricing`, `Output pricing`); `Free` reads as $0. A retired model leaves the table and is reported as not listed |
| Perplexity | `docs.perplexity.ai/docs/legacy/sonar/models/<id>.md` | one legacy page per Sonar model (Perplexity ended Sonar chat support on 2026-09-27 and the main pricing page no longer lists Sonar); the `Input Tokens` and `Output Tokens` blocks are read. `sonar-deep-research`'s citation, reasoning and search-query rates are not read, as before |
| Mistral | `docs.mistral.ai/inference/pricing` | the model data the page ships in its script pushes (`self.__next_f.push`), which its tables are drawn from. A model is found by the seed id in its own `modelIds` list, so a `-latest` alias reads whichever model Mistral says it points at. Only the `Input` and `Output` rates stated per `/M Tokens` are read (a model priced per minute, page or character is not read). Copies of other models nested in a record (`relatedModels`, `replacedBy`) are ignored, a retired model counts as not listed, and two records that claim one id at different prices are refused |
| Cohere | `docs.cohere.com/v2/docs/<slug>` (one page per model; the slug is the id without its date suffix, so `command-r7b-12-2024` is `command-r7b`) | the model block the page ships with its own source (`<ModelShowcase model={{ name, id, pricing: { input, output } }} />`, HTML-escaped in the page); the block's `id` must be the seed id, with the page's date suffix allowed (`command-r-plus` is `command-r-plus-08-2024`), so a sibling's page is refused. A free model has no `pricing` entry: only the sentence "<name> is free until rate limits are reached" for that exact name reads as $0 |
| Google (free and paid rows) | `aistudio.google.com/docs/pricing.md` (`ai.google.dev/gemini-api/docs/pricing` redirects there, to a page with no price tables in its HTML) | the section for the id, Standard panel only; a dated price ("$0.75 through December 31, 2026. $1.50 starting January 1, 2027.") is resolved against today's date, and the note says what it becomes |

**Rules every parser follows.** It fails closed: a page that is not in the expected shape, or does not list the model, returns a reason and the row keeps its last verified price. It never guesses and never falls back to a neighbouring row. It reads the plain standard-tier input and output price per 1M tokens; context window and output limit are still hand-checked (see "Derived fields" above). A parser-covered row is **never sent to Sonar**, even when a Perplexity key is set.

**What did not change.** A changed price is still held for manual review exactly as before; the parser only replaces where the proposal comes from. Every run-log entry now records `via` (`page-parser` or `sonar`).


**Why Mistral has a parser (2026-11-01).** `mistral-small-latest` went from OK to "invalid or missing price fields in response" between two weekly runs with no change to Mistral's page: Sonar returned a null price for a row whose price had not moved. That is the same failure the other parsers were written to remove, so Mistral was moved off Sonar rather than waiting for the next run to read it again.

**Why Cohere has a parser (2026-11-15).** `command-r-plus` went from OK to "invalid or missing price fields in response" between two weekly runs with no change to Cohere's page: Sonar returned no price for a row whose price had not moved, the same failure as Mistral's above. Cohere's pricing card is drawn in the browser, which is why it was thought unreadable by code, but the page also carries the model block the card is built from.

**Why Mistral reads the HTML page (2026-11-29).** All four Mistral rows failed in one run: the `.md` form of the pricing page began redirecting to a file with the section headings and no tables, and the visible HTML tables have no API-name column. The page data carries each model's API ids, `-latest` aliases included, which also replaced the hand-kept alias table and the dated switch for `mistral-large-latest`.

**A deprecated model is still listed.** OpenAI marks a retired-soon model in its table data by turning the name cell into `{label, deprecated}` instead of a plain string. Until that shape was read, `gpt-5.4-nano` was reported "not listed" (2026-11-15) while still on the page with its price. It is read now and the note says the page lists it as deprecated; whether to keep tracking it is a separate decision (see the roster check).

**"Not listed" is a signal, not an error to work around.** When a page stops listing a model, the row is `retained` with the reason "is not listed on ...", and the weekly email reports it the first time. Between 2026-10-11 and 2026-10-25 six OpenAI models (`gpt-5.5`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.4-nano`) were reported this way because the page text stopped drawing them; they are still in the page's table data, which is now what is read, so they refresh again. Together AI's `meta-llama/Llama-3.3-70B-Instruct-Turbo` was removed from Together's serverless models on 2026-10-22 and was reported as not listed until the tracked row moved to `meta-models/Muse-Glimmer-30B`; compare with the roster check before deciding whether to stop tracking a model.

**Proving it.** `node tools/pricing-worker/check-price-parsers-live.mjs` reads every covered row off the live pages from your machine and compares with the seed (not part of the gate: it needs the network). `POST /api/prices` with the same bearer token as `/api/refresh` does the same from the Worker, which is how to check that a provider serves the Worker's requests the way it serves yours. Neither writes anything. The offline tests (`test-prices.mjs`, part of the gate) run the parsers on trimmed captures of the real pages in `fixtures/`. When a provider changes its page, capture a new fixture and fix the parser; a parser that stops matching reports an error, it does not guess.

**The January 2027 Google price change needs no manual step.** The parser resolves the dated price against the date, so on 2027-01-01 the weekly run proposes the new price for the Gemini Flash rows like any other change, held for review.

### Email alerts (v3.63.413, widened v3.63.421 and v3.63.437)

The run log is pull — you have to remember to check `https://waxframe-pricing.weirdave.workers.dev/`. An email alert (via Cloudflare Email Routing's `send_email` binding) pushes instead, but only when something's actually worth a look:
- the whole run threw (KV unreachable, catastrophic failure)
- any provider/model needs review this run (`needs-review` — changed or first-time price, held per "Review-before-publish" above)
- a provider/model that succeeded (`confirmed`/`needs-review`) last run can't be read at all this run — the "their page probably changed" signal

Deliberately still silent on routine `retained` rows that consistently come back incomplete (Gemini's non-default free-tier models, Together, Grok in practice — expected Perplexity behavior, not a fault) and on `confirmed` (price genuinely unchanged, nothing to look at). Emailing on either every week would just be noise you'd learn to ignore.

Requires `waxframe.com`'s Email Routing enabled with a verified destination address. Keep the recipient out of source control: run `wrangler secret put PRICING_ALERT_TO`, enter the verified address, then deploy. The unrestricted `send_email` binding can send only to destinations already verified in the Cloudflare account. If the binding or secret is missing/misconfigured, `sendAlertEmail()` no-ops silently rather than breaking the refresh — email is a nice-to-have alert channel, not the source of truth.

**Where to look if something seems off:**
- **`https://waxframe-pricing.weirdave.workers.dev/`** — the status page shows a "Scheduled refresh log" (last 10 runs). Each entry lists every provider/model row as `confirmed`, `needs-review`, or `retained` (couldn't verify, with a reason). Check this before trusting a number for anything time-sensitive, e.g. before a demo, and before applying any `needs-review` proposal.
- **Your inbox** — see Email alerts above.
- **KV key `previous`** — the full payload from immediately before the last write. One-step rollback if a refresh ever produces something wrong despite validation (`wrangler kv key get --binding=PRICING_DATA previous --remote > rollback.json`, review it, then `wrangler kv key put --binding=PRICING_DATA latest --path=rollback.json --remote`). In practice this should rarely be needed now, since a scheduled run can no longer change a live price on its own — but it's still there for the manual-apply step.
- **`env.PERPLEXITY_API_KEY`** — a Worker secret, not in KV or git. If it's ever unset (rotated out, expired), `refreshPricing()` silently no-ops — the page keeps working off whatever's already in KV, it just stops auto-refreshing. Check/rotate via `Workers & Pages → waxframe-pricing → Settings → Variables and secrets`, or `wrangler secret put PERPLEXITY_API_KEY`.

**Deploying changes to this Worker** (the scheduled handler, cron config, or anything in `src/`) needs a Cloudflare API token scoped to **both** `Workers Scripts:Edit` and `Workers KV Storage:Edit` — the manual-pricing-update token from earlier (KV-only) isn't enough for `wrangler deploy` or `wrangler secret put`. Create one at `https://dash.cloudflare.com/profile/api-tokens` → Custom Token, and delete any narrower token it supersedes rather than leaving unused credentials around.

**Testing the review-gate decision logic** no longer needs a standalone throwaway script — `decideModelUpdate()` is exported from `src/index.js` and exercised directly by `node tools/pricing-worker/test-refresh-logic.mjs` (no KV/network, pure functions). For the research/network side specifically (`researchModel()`, `buildResearchPrompt()`, the source/confirmedModel validation), the old approach still applies: replicate the call in a standalone script that reads `data/pricing-seed.json`, calls the real Perplexity API, and just prints results — don't write anywhere. This is how the validation redesign in v3.63.413 was verified before deploy, including catching a real stale-pricing false-positive on Mistral in the first version of this feature. To test the email path specifically without waiting for a real trigger-worthy run, temporarily add a throwaway `fetch()` route that calls `sendAlertEmail()` directly, hit it once, confirm delivery, then remove the route and redeploy — don't leave a manual-trigger endpoint live permanently, it'd let anyone spam the alert inbox.
