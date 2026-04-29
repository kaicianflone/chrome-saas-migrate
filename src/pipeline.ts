/**
 * pipeline.ts — end-to-end orchestrator.
 *
 * Two entry points:
 *   - runPipeline(deps, opts): extract + map every product to a draft,
 *     updating the RunStore as it goes. Each SKU stops at
 *     "ready_for_review" so the user can approve in the UI. If autoPost
 *     is set (demo / headless mode), it also drives fill-amazon inline.
 *   - postSku(deps, runId, sku): fill the Amazon form for one approved
 *     SKU. Callers drive this from the approve endpoint or a "post all"
 *     button. Returns a PostOutcome telling the caller whether to kill
 *     the run (bot_flag), pause (captcha), or continue (posted/skip).
 *
 * Design notes:
 *   - Extractor and Filler are injected behind tiny interfaces so unit
 *     tests drive the whole flow with no Playwright, network, or LLM.
 *     The resolver is the same CategoryResolver used inside mapping.ts.
 *   - Kill-switch vs pause vs skip is the fix-#2 signal model from
 *     fill-amazon.ts. The pipeline translates filler errors into Run
 *     status transitions:
 *       bot_flag       -> run.status = "failed" (stop, don't retry)
 *       captcha        -> run.status = "paused" (user solves, resume)
 *       amazon_reject  -> sku.status = "failed", run keeps going
 *   - Resume: if runId points at an existing run, any SKU already in a
 *     terminal state (posted/skipped/failed) is skipped. Non-terminal
 *     SKUs get re-processed; that's wasteful for ready_for_review but
 *     it stays correct. Tighter resume logic is a v0.2 problem.
 */
import { mapProductToAmazonDraft, type AmazonDraft, type CategoryResolver } from "./mapping";
import {
  assertV1Complete,
  assessInputQuality,
  type ExtractionResult,
  type NormalizedProduct,
  type Result,
  type SkuError,
} from "./schema";
import type { FillResult } from "./fill-amazon";
import type { Run, RunStore, SkuState, SkuStatus } from "./run-store";

export interface Extractor {
  extract(shopDomain: string): Promise<Result<ExtractionResult, SkuError>>;
}

export interface Filler {
  fill(draft: AmazonDraft, runId: string): Promise<Result<FillResult, SkuError>>;
}

export type PipelineDeps = {
  extractor: Extractor;
  resolver: CategoryResolver;
  filler: Filler;
  store: RunStore;
  clock?: () => string;
};

export type PipelineOpts = {
  shopDomain: string;
  runId?: string;
  autoPost?: boolean;
};

export type PostOutcome =
  | { kind: "posted"; sku: string; draft_url: string }
  | { kind: "skipped"; sku: string; reason: string }
  | { kind: "paused"; sku: string; error: SkuError }
  | { kind: "killed"; sku: string; error: SkuError };

export async function runPipeline(
  deps: PipelineDeps,
  opts: PipelineOpts,
): Promise<Run> {
  const now = deps.clock ?? defaultClock;

  const existing = opts.runId ? await deps.store.getRun(opts.runId) : null;
  let run: Run =
    existing ??
    (await deps.store.createRun({
      shop_domain: opts.shopDomain,
      expected_skus: 0,
    }));

  run = (await deps.store.updateRun(run.id, { status: "extracting" })) ?? run;

  emitLog(deps, run.id, "info", `extracting from ${opts.shopDomain}`, now);
  const extractResult = await deps.extractor.extract(opts.shopDomain);
  if (!extractResult.ok) {
    emitLog(
      deps,
      run.id,
      "error",
      `extract failed: ${extractResult.error.message}`,
      now,
    );
    return (await deps.store.updateRun(run.id, { status: "failed" })) ?? run;
  }

  const { products } = extractResult.value;
  run =
    (await deps.store.updateRun(run.id, {
      expected_skus: products.length,
      status: "running",
    })) ?? run;

  for (const product of products) {
    const primarySku = primarySkuFor(product);
    const prior = await deps.store.getSku(run.id, primarySku);
    const state = prior && isTerminal(prior.status)
      ? prior
      : await processProduct(deps, run.id, product, now);

    await deps.store.updateRun(run.id, {
      completed_skus: await recountCompleted(deps, run.id),
    });

    if (!opts.autoPost) continue;
    if (state.status !== "ready_for_review" || !state.amazon_draft) continue;

    await deps.store.upsertSku(run.id, {
      ...state,
      status: "approved",
      updated_at: now(),
    });

    const outcome = await postSku(deps, run.id, primarySku);
    await deps.store.updateRun(run.id, {
      completed_skus: await recountCompleted(deps, run.id),
    });

    if (outcome.kind === "killed") {
      return (
        (await deps.store.updateRun(run.id, { status: "failed" })) ?? run
      );
    }
    if (outcome.kind === "paused") {
      return (
        (await deps.store.updateRun(run.id, { status: "paused" })) ?? run
      );
    }
  }

  return (
    (await deps.store.updateRun(run.id, {
      status: "completed",
      completed_skus: await recountCompleted(deps, run.id),
    })) ?? run
  );
}

/**
 * resumeRun — drain approved SKUs without re-extracting.
 *
 * Used after a captcha pause: the user solves the challenge in the
 * Amazon tab, then re-invokes csm with the runId. We post any SKU
 * sitting in "approved" and stop on bot_flag/captcha just like the
 * initial run. Anything in ready_for_review is left alone — the user
 * still needs to approve it via the UI.
 *
 * Does NOT re-extract from Shopify; the run already has its product
 * snapshots from the original run. Callers that want to pick up new
 * Shopify products should start a fresh run.
 */
export async function resumeRun(
  deps: PipelineDeps,
  runId: string,
): Promise<Run> {
  const run = await deps.store.getRun(runId);
  if (!run) throw new Error(`resumeRun: run ${runId} not found`);

  await deps.store.updateRun(runId, { status: "running" });

  const skuStates = await deps.store.listSkus(runId);
  for (const state of skuStates) {
    if (state.status !== "approved") continue;

    const outcome = await postSku(deps, runId, state.sku);
    await deps.store.updateRun(runId, {
      completed_skus: await recountCompleted(deps, runId),
    });

    if (outcome.kind === "killed") {
      return (
        (await deps.store.updateRun(runId, { status: "failed" })) ?? run
      );
    }
    if (outcome.kind === "paused") {
      return (
        (await deps.store.updateRun(runId, { status: "paused" })) ?? run
      );
    }
  }

  const remainingApprovals = (await deps.store.listSkus(runId)).some(
    (s) => s.status === "ready_for_review",
  );
  const finalStatus = remainingApprovals ? "running" : "completed";

  return (
    (await deps.store.updateRun(runId, {
      status: finalStatus,
      completed_skus: await recountCompleted(deps, runId),
    })) ?? run
  );
}

export async function postSku(
  deps: PipelineDeps,
  runId: string,
  sku: string,
): Promise<PostOutcome> {
  const now = deps.clock ?? defaultClock;
  const state = await deps.store.getSku(runId, sku);
  if (!state) return { kind: "skipped", sku, reason: "sku not found" };
  if (!state.amazon_draft) {
    return { kind: "skipped", sku, reason: "no draft to post" };
  }

  const fillResult = await deps.filler.fill(state.amazon_draft, runId);
  if (fillResult.ok) {
    await deps.store.upsertSku(runId, {
      ...state,
      status: "posted",
      amazon_draft_url: fillResult.value.amazon_draft_url,
      error: null,
      updated_at: now(),
    });
    return {
      kind: "posted",
      sku,
      draft_url: fillResult.value.amazon_draft_url,
    };
  }

  const e = fillResult.error;

  if (e.kind === "bot_flag") {
    await deps.store.upsertSku(runId, {
      ...state,
      status: "failed",
      error: e,
      updated_at: now(),
    });
    emitLog(deps, runId, "error", `bot_flag on ${sku}, killing run: ${e.message}`, now);
    return { kind: "killed", sku, error: e };
  }

  if (e.kind === "captcha") {
    await deps.store.upsertSku(runId, {
      ...state,
      status: "approved",
      error: e,
      updated_at: now(),
    });
    emitLog(deps, runId, "warn", `captcha on ${sku}, pausing run: ${e.message}`, now);
    return { kind: "paused", sku, error: e };
  }

  await deps.store.upsertSku(runId, {
    ...state,
    status: "failed",
    error: e,
    updated_at: now(),
  });
  return { kind: "skipped", sku, reason: e.message };
}

async function processProduct(
  deps: PipelineDeps,
  runId: string,
  product: NormalizedProduct,
  now: () => string,
): Promise<SkuState> {
  const primarySku = primarySkuFor(product);
  const base: SkuState = {
    sku: primarySku,
    status: "extracted",
    shopify_product: product,
    amazon_draft: null,
    amazon_draft_url: null,
    error: null,
    updated_at: now(),
  };
  await deps.store.upsertSku(runId, base);

  const v1 = assertV1Complete(product);
  if (!v1.ok) return fail(deps, runId, base, v1.error, now);

  const quality = assessInputQuality(product);
  if (!quality.ok) return fail(deps, runId, base, quality.error, now);

  const mapped = await mapProductToAmazonDraft(v1.value, deps.resolver);
  if (!mapped.ok) return fail(deps, runId, base, mapped.error, now);

  const ready: SkuState = {
    ...base,
    amazon_draft: mapped.value,
    status: "ready_for_review",
    updated_at: now(),
  };
  await deps.store.upsertSku(runId, ready);
  return ready;
}

async function fail(
  deps: PipelineDeps,
  runId: string,
  base: SkuState,
  error: SkuError,
  now: () => string,
): Promise<SkuState> {
  const failed: SkuState = {
    ...base,
    status: "failed",
    error,
    updated_at: now(),
  };
  await deps.store.upsertSku(runId, failed);
  return failed;
}

async function recountCompleted(
  deps: PipelineDeps,
  runId: string,
): Promise<number> {
  const list = await deps.store.listSkus(runId);
  return list.filter((s) => isTerminal(s.status)).length;
}

function primarySkuFor(product: NormalizedProduct): string {
  return product.variants[0]?.sku ?? product.shopify_product_id;
}

function isTerminal(status: SkuStatus): boolean {
  return status === "posted" || status === "skipped" || status === "failed";
}

function defaultClock(): string {
  return new Date().toISOString();
}

function emitLog(
  deps: PipelineDeps,
  runId: string,
  level: "info" | "warn" | "error",
  message: string,
  now: () => string,
): void {
  deps.store.emit({
    type: "log",
    run_id: runId,
    level,
    message,
    ts: now(),
  });
}
