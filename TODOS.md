# TODOs

Tracked deferred work. Open items below; completed items move to the bottom with the version they shipped in.

## Open — v0.1 quality gates

These block honest "this works" claims. Roughly priority-ordered.

### 1. 150-SKU LLM eval harness (`src/eval/run.ts`)

Hand-labeled fixture set (50 unambiguous, 50 ambiguous, 50 adversarial across Home & Kitchen subnodes) plus a runner that scores `haikuClassifier` against ground truth.

**Targets:** top-1 accuracy ≥ 90%, severe_miss_rate < 2% (severe = wrong primary node, e.g. Cookware → Bedding).

**Why:** the classifier is the load-bearing piece of the migration story. Without an eval set, "two-pass resolver works" is a vibe, not a claim. Wire to `package.json` `eval` script and gate releases on it.

### 2. Live Amazon Seller Central shake-down

`fill-amazon.ts` selectors are best-effort against the current "Add a Product" form. Has not been run end-to-end against a live seller account.

**Action:** record a HAR (with PII redacted) of one full happy-path post on a test seller account. Build a fixture-replay harness in `test/e2e/` so DOM drift fails CI, not production.

### 3. Consent disclosure flow (`src/consent.ts`)

README promises a one-screen risk disclosure on first launch with `~/.csm/consent.json` storage. Code does not exist yet. Either build it or remove the promise from README.

### 4. `csm auth` helper command

Opens both Chromium contexts to Shopify Admin login and Amazon Seller Central, waits for user to log in, then closes. First-run convenience so users don't have to start a real run just to log in.

### 5. CI: `.github/workflows/ci.yml`

`bun run typecheck && bun test` on push and PR. Required check before merge.

### 6. Scheduled canary

Daily run against a tiny fixture store to catch DOM drift early. Posts to a channel or opens an issue when red. Tied to the fixture-replay harness in #2.

### 7. Read-only mode for `csm server`

Currently the server can mutate via approve/skip even though there's no filler attached, which leaves SKUs in `approved` with no one to drain them. Either gate write routes on filler presence or document the pairing requirement loudly.

### 8. Adaptive rate limit

README claims an adaptive rate limit between Amazon posts. Implementation is currently a fixed jitter. Either implement the back-off-on-error/speed-up-on-success controller or update the README.

## Open — v0.2 backlog

### 9. Real Amazon browse tree

`src/browse-tree.ts` is hand-curated. Replace with one regenerated from Amazon's browse-node API for completeness and freshness. Track the regeneration script so anyone can refresh it.

### 10. Three merchant interviews

`docs/user-interviews-001.md`. Talk to three real Shopify merchants about whether this saves them an afternoon, and what they actually want next (Apparel? Etsy? eBay?). Anything else is product-by-vibes.

### 11. `/migrate-saas` Claude Code skill

The eventual home for this. CLI is the engine; skill is the car. Wraps login, consent, run, review, post into a conversational flow. Blocked on #1–#3 (eval, live shake-down, consent) — don't ship the skill until those are real.

### 12. Day 13-14 demo video

Two-minute screen recording of a real run end-to-end. The single best lead-gen artifact. Blocked on #2.

## Completed

(empty — this is the init commit)
