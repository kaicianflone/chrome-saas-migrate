#!/usr/bin/env bun
/**
 * csm — chrome-saas-migrate CLI.
 *
 * Commands:
 *   csm run <shopDomain>    Migrate products from a Shopify store.
 *   csm server              Start the review UI only (no pipeline).
 *   csm resume <runId>      Resume a paused run. (v0.2 — needs JSONL persistence)
 *   csm --version | -v
 *   csm --help    | -h
 *
 * Flags:
 *   --port <n>              Review UI port (default 7777).
 *   --auto-post             Post drafts without user approval (demo / testing).
 *   --headless              Launch browsers headless (CI / debugging only).
 *
 * Environment:
 *   ANTHROPIC_API_KEY       Required for category classification.
 */
import Anthropic from "@anthropic-ai/sdk";
import { launchBrowsers } from "./browser";
import { HOME_BROWSE_TREE } from "./browse-tree";
import { haikuClassifier, twoPassResolver } from "./category-resolver";
import { extractAllProducts, playwrightGraphQLClient } from "./extract-shopify";
import { fillAmazonDraft } from "./fill-amazon";
import { jsonlRunStore } from "./jsonl-run-store";
import {
  postSku,
  resumeRun,
  runPipeline,
  type Extractor,
  type Filler,
  type PipelineDeps,
} from "./pipeline";
import { createHandler } from "./server";

const VERSION = "0.1.0-alpha.0";
const DEFAULT_PORT = 7777;

type Flags = {
  port: number;
  autoPost: boolean;
  headless: boolean;
};

type ParsedArgs = {
  command: string | null;
  positional: string[];
  flags: Flags;
};

function parseArgs(argv: string[]): ParsedArgs {
  const flags: Flags = { port: DEFAULT_PORT, autoPost: false, headless: false };
  const positional: string[] = [];
  let command: string | null = null;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--port") {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0) die(`--port expects a positive number`);
      flags.port = n;
    } else if (a === "--auto-post") {
      flags.autoPost = true;
    } else if (a === "--headless") {
      flags.headless = true;
    } else if (a === "--version" || a === "-v") {
      console.log(VERSION);
      process.exit(0);
    } else if (a === "--help" || a === "-h") {
      printHelp();
      process.exit(0);
    } else if (a.startsWith("--")) {
      die(`unknown flag: ${a}`);
    } else if (command === null) {
      command = a;
    } else {
      positional.push(a);
    }
  }

  return { command, positional, flags };
}

function printHelp(): void {
  console.log(`csm v${VERSION} — Shopify to Amazon migration via logged-in browser sessions

Usage:
  csm run <shopDomain>           Migrate a Shopify store to Amazon drafts
  csm server                     Start the review UI only
  csm resume <runId>             Resume a paused run (v0.2 — needs persistence)
  csm --version                  Print version
  csm --help                     Print this help

Flags:
  --port <n>                     Review UI port (default ${DEFAULT_PORT})
  --auto-post                    Post drafts without user approval (demo)
  --headless                     Launch browsers headless

Environment:
  ANTHROPIC_API_KEY              Required for category classification
`);
}

function die(message: string): never {
  console.error(`csm: ${message}`);
  console.error(`Run 'csm --help' for usage.`);
  process.exit(1);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.command === null) {
    printHelp();
    return;
  }

  if (args.command === "run") return cmdRun(args);
  if (args.command === "server") return cmdServer(args);
  if (args.command === "resume") return cmdResume(args);

  die(`unknown command: ${args.command}`);
}

async function cmdRun(args: ParsedArgs): Promise<void> {
  const shopDomain = args.positional[0];
  if (!shopDomain) die("usage: csm run <shopDomain>");
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) die("ANTHROPIC_API_KEY is not set");

  console.log(`csm v${VERSION} — migrating ${shopDomain} -> Amazon Home & Kitchen`);

  const browsers = await launchBrowsers({ headless: args.flags.headless });
  console.log("Chromium launched. Log in to Shopify and Amazon Seller Central if needed.");

  const store = await jsonlRunStore();
  const anthropic = new Anthropic({ apiKey });
  const classifier = haikuClassifier({
    client: anthropic,
    browseTree: HOME_BROWSE_TREE,
  });
  const resolver = twoPassResolver(classifier);

  const extractor: Extractor = {
    extract: (shop) =>
      extractAllProducts(
        playwrightGraphQLClient({ context: browsers.shopify, shopDomain: shop }),
        shop,
      ),
  };
  const filler: Filler = {
    fill: (draft, runId) =>
      fillAmazonDraft(draft, { context: browsers.amazon, runId }),
  };
  const deps: PipelineDeps = { extractor, resolver, filler, store };

  const server = Bun.serve({
    port: args.flags.port,
    hostname: "127.0.0.1",
    fetch: createHandler({ store }),
  });
  console.log(`Review UI: http://localhost:${server.port}`);

  const run = await store.createRun({ shop_domain: shopDomain, expected_skus: 0 });
  console.log(`Run ID: ${run.id}`);

  const onApproval = wireApprovalHandler(deps, run.id);
  const unsubscribe = store.subscribe(run.id, onApproval.listener);

  const shutdown = async () => {
    unsubscribe();
    await onApproval.drain();
    server.stop();
    await browsers.close();
  };

  process.once("SIGINT", async () => {
    console.log("\nShutting down...");
    await shutdown();
    process.exit(0);
  });
  process.once("SIGTERM", async () => {
    await shutdown();
    process.exit(0);
  });

  try {
    const final = await runPipeline(deps, {
      shopDomain,
      runId: run.id,
      autoPost: args.flags.autoPost,
    });
    console.log(
      `Pipeline: ${final.status} (${final.completed_skus}/${final.expected_skus} terminal)`,
    );
  } catch (e) {
    console.error(`Pipeline crashed: ${e instanceof Error ? e.message : String(e)}`);
    await shutdown();
    process.exit(1);
  }

  if (args.flags.autoPost) {
    await shutdown();
    return;
  }

  console.log("Drafts ready. Open the UI to review, then approve or skip each one.");
  console.log("Ctrl-C to exit. (Approved SKUs post to Amazon as you approve them.)");
  // Stay alive for user approvals. SIGINT handler triggers shutdown.
  await new Promise(() => {});
}

async function cmdServer(args: ParsedArgs): Promise<void> {
  const store = await jsonlRunStore();
  const server = Bun.serve({
    port: args.flags.port,
    hostname: "127.0.0.1",
    fetch: createHandler({ store }),
  });
  console.log(`csm server: http://localhost:${server.port}`);
  console.log("Reading runs from ~/.csm/runs/. Ctrl-C to stop.");
  process.once("SIGINT", () => {
    server.stop();
    process.exit(0);
  });
  await new Promise(() => {});
}

async function cmdResume(args: ParsedArgs): Promise<void> {
  const runId = args.positional[0];
  if (!runId) die("usage: csm resume <runId>");
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) die("ANTHROPIC_API_KEY is not set");

  const store = await jsonlRunStore();
  const run = await store.getRun(runId);
  if (!run) die(`run ${runId} not found in ~/.csm/runs/`);

  console.log(`csm v${VERSION} — resuming ${run.id} (${run.shop_domain}, status=${run.status})`);

  const browsers = await launchBrowsers({ headless: args.flags.headless });
  console.log("Chromium launched. Solve any pending CAPTCHA in the Amazon tab.");

  const anthropic = new Anthropic({ apiKey });
  const classifier = haikuClassifier({
    client: anthropic,
    browseTree: HOME_BROWSE_TREE,
  });
  const resolver = twoPassResolver(classifier);

  const extractor: Extractor = {
    extract: (shop) =>
      extractAllProducts(
        playwrightGraphQLClient({ context: browsers.shopify, shopDomain: shop }),
        shop,
      ),
  };
  const filler: Filler = {
    fill: (draft, rid) =>
      fillAmazonDraft(draft, { context: browsers.amazon, runId: rid }),
  };
  const deps: PipelineDeps = { extractor, resolver, filler, store };

  const server = Bun.serve({
    port: args.flags.port,
    hostname: "127.0.0.1",
    fetch: createHandler({ store }),
  });
  console.log(`Review UI: http://localhost:${server.port}`);

  const onApproval = wireApprovalHandler(deps, run.id);
  const unsubscribe = store.subscribe(run.id, onApproval.listener);

  const shutdown = async () => {
    unsubscribe();
    await onApproval.drain();
    server.stop();
    await browsers.close();
  };

  process.once("SIGINT", async () => {
    console.log("\nShutting down...");
    await shutdown();
    process.exit(0);
  });
  process.once("SIGTERM", async () => {
    await shutdown();
    process.exit(0);
  });

  try {
    const final = await resumeRun(deps, run.id);
    console.log(
      `Resume: ${final.status} (${final.completed_skus}/${final.expected_skus} terminal)`,
    );
  } catch (e) {
    console.error(`Resume crashed: ${e instanceof Error ? e.message : String(e)}`);
    await shutdown();
    process.exit(1);
  }

  console.log("Drafts ready. Open the UI to review remaining SKUs.");
  console.log("Ctrl-C to exit.");
  await new Promise(() => {});
}

function wireApprovalHandler(deps: PipelineDeps, runId: string) {
  let queue: Promise<void> = Promise.resolve();

  return {
    listener: (event: Parameters<Parameters<typeof deps.store.subscribe>[1]>[0]) => {
      if (event.type !== "sku_update") return;
      if (event.state.status !== "approved") return;
      const sku = event.sku;
      queue = queue.then(() => handleApproval(deps, runId, sku));
    },
    drain: () => queue.catch(() => {}),
  };
}

async function handleApproval(
  deps: PipelineDeps,
  runId: string,
  sku: string,
): Promise<void> {
  const outcome = await postSku(deps, runId, sku);
  if (outcome.kind === "posted") {
    console.log(`  posted: ${sku} -> ${outcome.draft_url}`);
  } else if (outcome.kind === "killed") {
    console.error(`  BOT_FLAG on ${sku}: ${outcome.error.message}`);
    console.error("  run killed. Stop, wait, and try again later.");
  } else if (outcome.kind === "paused") {
    console.warn(`  CAPTCHA on ${sku}: ${outcome.error.message}`);
    console.warn("  solve in the Amazon browser tab, then approve the SKU again.");
  } else {
    console.warn(`  skipped ${sku}: ${outcome.reason}`);
  }
}

main().catch((e) => {
  console.error(`csm fatal: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  process.exit(1);
});
