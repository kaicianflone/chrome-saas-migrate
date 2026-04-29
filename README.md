# chrome-saas-migrate

Zero-setup Shopify → Amazon product migration that rides your logged-in browser sessions. No API keys. No OAuth. No paid plans. Runs entirely on your machine.

> 🚧 **Heavy WIP. Personal project.** I'm still actively building this. The plumbing works (extract, classify, map, fill, persist, resume), but it has not yet been run end-to-end against a real Amazon Seller Central account by anyone other than me. Things will break. Selectors will rot. The UI is intentionally ugly. **Do not point this at a production seller account.** See [Risks](#-risks-you-need-to-understand-before-running-this) below.
>
> **Where this is going:** the eventual home for this is a Claude Code skill: `/migrate-saas`. The current CLI is the working prototype. Once the v0.1 happy path is stable on Home & Kitchen, the plan is to package it as a skill so any merchant running Claude Code can type `/migrate-saas` and get walked through the full loop without learning the CLI flags. The skill will cover login, consent, extraction, review, and posting. Treat the current repo as the engine, not the finished car.

**Status:** `v0.1.0-alpha` — early access. Expect rough edges.

## What it does

1. You open Shopify admin and Amazon Seller Central in a browser window we launch.
2. You log in normally (including 2FA).
3. We read your products from Shopify's Admin GraphQL API using the session you just authenticated.
4. We fill Amazon Seller Central's "Add a Product" form for each SKU, one at a time, through the browser you're watching.
5. You review each draft before it goes live.

That's the whole loop. No API credentials. No app approval. No middleman server.

## Why this exists

Existing cross-listing tools charge $29-$99/month and still need you to paste API keys, approve OAuth scopes, or install a Shopify private app. That friction kills the first-time experience for a solo merchant testing whether Amazon is even worth the effort.

This tool reuses the sessions already in your browser. If you can log into Shopify and Amazon in Chrome, you can run this.

## Install

Requires [Bun](https://bun.sh) 1.3 or newer and an `ANTHROPIC_API_KEY` in your environment.

```bash
git clone https://github.com/kaicianflone/chrome-saas-migrate
cd chrome-saas-migrate
bun install
bun src/cli.ts run <your-shop>.myshopify.com
```

The CLI launches two Chromium windows (one for Shopify, one for Amazon) and prints a review URL like `http://localhost:7777`. Log into both stores in the windows, then watch the run unfold.

Other commands:

```bash
bun src/cli.ts server          # review UI only, reads existing runs from ~/.csm/runs/
bun src/cli.ts resume <runId>  # resume a paused run (e.g. after solving a CAPTCHA)
bun src/cli.ts --help
```

## ⚠️ Risks you need to understand before running this

This is the honest version. Read it.

### 1. Your Amazon seller account could get flagged

Amazon aggressively detects automation on Seller Central. We use Playwright with a persistent user-data dir, human-like typing cadence, and an adaptive rate limit to reduce that risk, but we cannot eliminate it. A flagged account can be suspended, which blocks your listings and holds your payouts while Amazon investigates.

**Recommendation for v0.1:** Run this against a secondary or test seller account first, not your primary revenue-generating account. Once you trust the output, you can decide whether to run it against your main store.

### 2. CAPTCHAs and bot-detection pages happen

When Amazon shows a CAPTCHA or an unusual-activity page, we stop the run and ask you to solve it in the same browser window. The session resumes from the next SKU. We will not try to solve CAPTCHAs for you. We will not run indefinitely against bot-detection pages.

### 3. Shopify and Amazon can change their interfaces at any time

This tool talks to Shopify's Admin GraphQL API (stable) and Amazon's Seller Central DOM (not stable). When Amazon ships a redesign, our selectors break. We ship fixture-replay tests and a scheduled canary against a real test store to catch drift quickly, but there will be windows where the tool is broken for a given category.

### 4. v0.1 supports one category: Home & Kitchen

We're launching with Home & Kitchen (housewares, home decor, kitchenware, textiles, candles) because it's not gated on Amazon (no category approval needed, no brand approval for most subnodes), has a manageable attribute set, and overlaps heavily with what small Shopify merchants actually sell. Apparel, Beauty, and everything else come later. If your catalog is primarily outside Home & Kitchen, this tool is not yet useful to you.

We explicitly do NOT support Beauty in v0.1. Amazon gates most of the Beauty money node (Skin Care Topicals, Makeup, Fragrance) behind category and brand approval, which means drafts from non-approved sellers can't be published. Shipping a tool that creates dead-end drafts is worse than not shipping.

### 5. This is alpha software

You will hit bugs. Error messages may be cryptic. The UI will feel unfinished. If this is a problem for your business-critical workflow, wait for a later version.

## First run

On first launch we ask you to read and accept a one-screen risk disclosure that captures the above. Your consent is stored in `~/.csm/consent.json` so we don't ask again. You can revoke it any time by deleting that file.

## What gets stored locally

- `~/.csm/consent.json` — your accepted risk disclosure (one line of JSON)
- `~/.csm/runs/{runId}.jsonl` — per-SKU migration log for crash recovery and review
- `~/.csm/browser/` — Playwright persistent user-data dir (your Shopify + Amazon sessions live here — treat it like a password manager)

Nothing is sent to our servers. There are no servers.

The one external network call is to Anthropic's Claude API for category mapping (we send the product title and description, nothing else). You need an `ANTHROPIC_API_KEY` in your environment. We will make this optional in a later version.

## How this compares to alternatives

| Tool | Setup | Monthly cost | Open source |
|---|---|---|---|
| Crosslist Magic | Chrome extension install | $29 | No |
| CrossLister | OAuth both platforms | $49-$99 | No |
| ListFlow | Shopify private app + OAuth | $39 | No |
| **chrome-saas-migrate** | `bun install` | $0 | Yes (MIT) |

## Roadmap: `/migrate-saas` skill

The current CLI is a working prototype. The intended distribution channel is a Claude Code skill named `/migrate-saas`. When that lands, the experience becomes:

1. Type `/migrate-saas` in any Claude Code session.
2. Skill opens the two Chromium windows, walks you through login, asks for consent.
3. Skill drives extraction, mapping, review, and posting with conversational checkpoints.
4. You approve drafts in the UI; skill posts them one by one and tells you when to stop.

Until that ships, this repo is the engine. Everything is held together with a CLI, a Bun HTTP server for the review UI, and an append-only JSONL log so a crash or a CAPTCHA pause doesn't lose work.

### What's working today

- Extraction from Shopify Admin GraphQL via the logged-in session
- Two-pass category classification with Claude Haiku (Home & Kitchen browse tree)
- Mapping into a normalized Amazon draft schema with v1 attribute checks
- Crash-safe persistence (`~/.csm/runs/{runId}.jsonl`, last-write-wins replay)
- Resume after CAPTCHA pause
- Local review UI with SSE event stream

### What's not working yet

- The Amazon DOM filler has not been run against a live Seller Central account end-to-end. The selectors are best-effort against the current "Add a Product" form and will need a real shake-down.
- No 150-SKU LLM eval set yet. The classifier's accuracy claim is unverified outside hand-picked fixtures.
- No `csm auth` helper — you currently log in manually after the browsers launch.
- No CI, no scheduled canary, no fixture-replay harness with PII redaction.
- No consent disclosure flow yet (the README mentions one as the intended UX; the code is parked in TODO).
- No e2e tests. Unit suite is solid (130+ tests) but it doesn't catch DOM drift.

If any of those gaps matter to you, the tool is not ready for your use case. They will close before the `/migrate-saas` skill ships.

## License

MIT. You can use, modify, and redistribute this freely. No warranty. See [LICENSE](./LICENSE).

## Contributing

Bug reports and PRs welcome at https://github.com/kaicianflone/chrome-saas-migrate/issues. This is a personal WIP, so I may move slowly or change direction without notice. Before sending a PR, run `bun run typecheck && bun test`. We ship with strict TypeScript and record-once fixture tests — don't turn off the checks, fix the code.
