import { describe, expect, test } from "bun:test";
import {
  postSku,
  resumeRun,
  runPipeline,
  type Extractor,
  type Filler,
  type PipelineDeps,
} from "../../src/pipeline";
import type { AmazonDraft, CategoryResolver } from "../../src/mapping";
import { inMemoryRunStore } from "../../src/run-store";
import {
  err,
  ok,
  type ExtractionResult,
  type NormalizedProduct,
  type Result,
  type SkuError,
} from "../../src/schema";
import type { FillResult } from "../../src/fill-amazon";

const SHOP = "example.myshopify.com";

function makeProduct(
  overrides: Partial<NormalizedProduct> = {},
): NormalizedProduct {
  return {
    schema_version: "v1",
    shopify_product_id: "gid://shopify/Product/1",
    title: "Ceramic Coffee Mug 16oz Matte Black",
    description_html:
      "<p>Heavy-bodied ceramic mug with matte finish, dishwasher safe.</p>",
    images: [
      { url: "https://cdn.shop/1.jpg", width: 800, height: 800, alt: null },
    ],
    variants: [
      {
        sku: "SKU-1",
        barcode: null,
        option_values: [],
        price: { amount: "19.00", currency: "USD" },
        inventory_quantity: 10,
      },
    ],
    vendor: "Acme Housewares",
    product_type: "Mug",
    ...overrides,
  };
}

function fixedClock(): () => string {
  let n = 0;
  return () => `2026-04-20T00:00:${String(n++).padStart(2, "0")}.000Z`;
}

function extractorReturning(
  products: NormalizedProduct[],
  fail?: SkuError,
): Extractor {
  return {
    async extract(): Promise<Result<ExtractionResult, SkuError>> {
      if (fail) return err(fail);
      return ok({
        source: {
          shop_domain: SHOP,
          extracted_at: "2026-04-20T00:00:00.000Z",
          expected_product_count: products.length,
          actual_product_count: products.length,
        },
        products,
      });
    },
  };
}

function homeResolver(confidence = 0.9): CategoryResolver {
  return {
    async resolve() {
      return ok({
        category: "home",
        path: ["Home & Kitchen", "Kitchen & Dining", "Drinkware", "Mugs"],
        confidence,
      });
    },
  };
}

function unresolvedResolver(): CategoryResolver {
  return {
    async resolve() {
      return err({
        kind: "category_unresolved",
        sku: "SKU-1",
        message: "no candidates",
      });
    },
  };
}

function scriptedFiller(
  script: Array<Result<FillResult, SkuError>>,
): { filler: Filler; calls: number } {
  const state = { calls: 0 };
  const filler: Filler = {
    async fill(draft) {
      const step = script[state.calls] ?? script[script.length - 1]!;
      state.calls += 1;
      if (step.ok) {
        return ok({
          sku: draft.sku,
          amazon_draft_url: step.value.amazon_draft_url,
          idempotency_key: `csm-run-${draft.sku}`,
        });
      }
      return step;
    },
  };
  return { filler, get calls() { return state.calls; } } as {
    filler: Filler;
    calls: number;
  };
}

function baseDeps(partial: Partial<PipelineDeps>): PipelineDeps {
  return {
    extractor: partial.extractor ?? extractorReturning([]),
    resolver: partial.resolver ?? homeResolver(),
    filler:
      partial.filler ??
      {
        async fill() {
          throw new Error("filler should not be called");
        },
      },
    store: partial.store ?? inMemoryRunStore({ idGen: () => "run-test" }),
    clock: partial.clock ?? fixedClock(),
  };
}

describe("runPipeline", () => {
  test("happy path: every product maps to ready_for_review", async () => {
    const products = [
      makeProduct({ shopify_product_id: "p1", variants: [{ sku: "A", barcode: null, option_values: [], price: { amount: "10.00", currency: "USD" }, inventory_quantity: 1 }] }),
      makeProduct({ shopify_product_id: "p2", variants: [{ sku: "B", barcode: null, option_values: [], price: { amount: "12.00", currency: "USD" }, inventory_quantity: 1 }] }),
    ];
    const deps = baseDeps({ extractor: extractorReturning(products) });

    const run = await runPipeline(deps, { shopDomain: SHOP });
    expect(run.status).toBe("completed");
    expect(run.expected_skus).toBe(2);

    const skus = await deps.store.listSkus(run.id);
    expect(skus.map((s) => s.status).sort()).toEqual([
      "ready_for_review",
      "ready_for_review",
    ]);
    expect(skus.every((s) => s.amazon_draft !== null)).toBe(true);
  });

  test("extract failure marks run failed, no SKUs created", async () => {
    const deps = baseDeps({
      extractor: extractorReturning([], {
        kind: "captcha",
        sku: "__extract__",
        message: "Shopify session expired",
      }),
    });
    const run = await runPipeline(deps, { shopDomain: SHOP });
    expect(run.status).toBe("failed");
    expect(await deps.store.listSkus(run.id)).toHaveLength(0);
  });

  test("per-SKU preflight failure does not stop the run", async () => {
    const good = makeProduct({ shopify_product_id: "p-good" });
    const noImages = makeProduct({
      shopify_product_id: "p-bad",
      images: [],
      variants: [
        {
          sku: "BAD-1",
          barcode: null,
          option_values: [],
          price: { amount: "5.00", currency: "USD" },
          inventory_quantity: 1,
        },
      ],
    });
    const deps = baseDeps({ extractor: extractorReturning([good, noImages]) });

    const run = await runPipeline(deps, { shopDomain: SHOP });
    expect(run.status).toBe("completed");

    const skus = await deps.store.listSkus(run.id);
    const bySku = new Map(skus.map((s) => [s.sku, s]));
    expect(bySku.get("SKU-1")!.status).toBe("ready_for_review");
    expect(bySku.get("BAD-1")!.status).toBe("failed");
    expect(bySku.get("BAD-1")!.error?.kind).toBe("missing_attr");
  });

  test("low-quality input marks SKU failed with low_quality_input", async () => {
    const thin = makeProduct({ title: "Mug", description_html: "<p>Hi</p>" });
    const deps = baseDeps({ extractor: extractorReturning([thin]) });

    const run = await runPipeline(deps, { shopDomain: SHOP });
    const sku = (await deps.store.listSkus(run.id))[0]!;
    expect(sku.status).toBe("failed");
    expect(sku.error?.kind).toBe("low_quality_input");
  });

  test("category_unresolved marks SKU failed", async () => {
    const deps = baseDeps({
      extractor: extractorReturning([makeProduct()]),
      resolver: unresolvedResolver(),
    });

    const run = await runPipeline(deps, { shopDomain: SHOP });
    const sku = (await deps.store.listSkus(run.id))[0]!;
    expect(sku.status).toBe("failed");
    expect(sku.error?.kind).toBe("category_unresolved");
    expect(run.status).toBe("completed");
  });

  test("autoPost happy path marks SKUs posted", async () => {
    const p = makeProduct();
    const { filler } = scriptedFiller([
      ok({
        sku: "SKU-1",
        amazon_draft_url: "https://sellercentral.amazon.com/abis/product/drafts/XYZ",
        idempotency_key: "",
      }),
    ]);
    const deps = baseDeps({ extractor: extractorReturning([p]), filler });

    const run = await runPipeline(deps, { shopDomain: SHOP, autoPost: true });
    const sku = (await deps.store.listSkus(run.id))[0]!;
    expect(run.status).toBe("completed");
    expect(sku.status).toBe("posted");
    expect(sku.amazon_draft_url).toContain("drafts/XYZ");
  });

  test("autoPost: bot_flag kills run, remaining SKUs stay pending/unprocessed", async () => {
    const products = [
      makeProduct({ shopify_product_id: "p1", variants: [{ sku: "A", barcode: null, option_values: [], price: { amount: "10.00", currency: "USD" }, inventory_quantity: 1 }] }),
      makeProduct({ shopify_product_id: "p2", variants: [{ sku: "B", barcode: null, option_values: [], price: { amount: "12.00", currency: "USD" }, inventory_quantity: 1 }] }),
    ];
    const { filler } = scriptedFiller([
      err({ kind: "bot_flag", sku: "A", message: "kill-switch: unusual activity" }),
    ]);
    const deps = baseDeps({ extractor: extractorReturning(products), filler });

    const run = await runPipeline(deps, { shopDomain: SHOP, autoPost: true });
    expect(run.status).toBe("failed");

    const skus = await deps.store.listSkus(run.id);
    const a = skus.find((s) => s.sku === "A")!;
    const b = skus.find((s) => s.sku === "B");
    expect(a.status).toBe("failed");
    expect(a.error?.kind).toBe("bot_flag");
    expect(b).toBeUndefined();
  });

  test("autoPost: captcha pauses run", async () => {
    const { filler } = scriptedFiller([
      err({ kind: "captcha", sku: "SKU-1", message: "CAPTCHA, solve in browser" }),
    ]);
    const deps = baseDeps({
      extractor: extractorReturning([makeProduct()]),
      filler,
    });

    const run = await runPipeline(deps, { shopDomain: SHOP, autoPost: true });
    expect(run.status).toBe("paused");
    const sku = (await deps.store.listSkus(run.id))[0]!;
    expect(sku.status).toBe("approved");
    expect(sku.error?.kind).toBe("captcha");
  });

  test("autoPost: amazon_reject skips SKU, run continues", async () => {
    const products = [
      makeProduct({ shopify_product_id: "p1", variants: [{ sku: "A", barcode: null, option_values: [], price: { amount: "10.00", currency: "USD" }, inventory_quantity: 1 }] }),
      makeProduct({ shopify_product_id: "p2", variants: [{ sku: "B", barcode: null, option_values: [], price: { amount: "12.00", currency: "USD" }, inventory_quantity: 1 }] }),
    ];
    const { filler } = scriptedFiller([
      err({ kind: "amazon_reject", sku: "A", message: "title too long" }),
      ok({ sku: "B", amazon_draft_url: "https://x/drafts/b", idempotency_key: "" }),
    ]);
    const deps = baseDeps({ extractor: extractorReturning(products), filler });

    const run = await runPipeline(deps, { shopDomain: SHOP, autoPost: true });
    expect(run.status).toBe("completed");
    const skus = await deps.store.listSkus(run.id);
    expect(skus.find((s) => s.sku === "A")!.status).toBe("failed");
    expect(skus.find((s) => s.sku === "B")!.status).toBe("posted");
  });

  test("resume: terminal SKUs from a prior run are skipped", async () => {
    const store = inMemoryRunStore({ idGen: () => "run-resume" });
    const product = makeProduct();
    const run = await store.createRun({ shop_domain: SHOP, expected_skus: 1 });

    await store.upsertSku(run.id, {
      sku: "SKU-1",
      status: "posted",
      shopify_product: product,
      amazon_draft: null,
      amazon_draft_url: "https://prior/drafts/SKU-1",
      error: null,
      updated_at: "2026-04-19T00:00:00.000Z",
    });

    const resolver: CategoryResolver = {
      async resolve() {
        throw new Error("resolver should not be called on resumed terminal sku");
      },
    };
    const deps = baseDeps({
      extractor: extractorReturning([product]),
      resolver,
      store,
    });

    const out = await runPipeline(deps, { shopDomain: SHOP, runId: run.id });
    expect(out.status).toBe("completed");
    const sku = (await store.listSkus(run.id))[0]!;
    expect(sku.status).toBe("posted");
    expect(sku.amazon_draft_url).toBe("https://prior/drafts/SKU-1");
  });

  test("expected_skus is updated to actual product count", async () => {
    const products = [makeProduct(), makeProduct({ shopify_product_id: "p2", variants: [{ sku: "B", barcode: null, option_values: [], price: { amount: "10.00", currency: "USD" }, inventory_quantity: 1 }] })];
    const deps = baseDeps({ extractor: extractorReturning(products) });
    const run = await runPipeline(deps, { shopDomain: SHOP });
    expect(run.expected_skus).toBe(2);
  });

  test("completed_skus reflects terminal SKUs", async () => {
    const good = makeProduct();
    const bad = makeProduct({
      shopify_product_id: "p2",
      images: [],
      variants: [
        {
          sku: "BAD",
          barcode: null,
          option_values: [],
          price: { amount: "5.00", currency: "USD" },
          inventory_quantity: 1,
        },
      ],
    });
    const deps = baseDeps({ extractor: extractorReturning([good, bad]) });
    const run = await runPipeline(deps, { shopDomain: SHOP });
    // good -> ready_for_review (not terminal), bad -> failed (terminal)
    expect(run.completed_skus).toBe(1);
  });
});

describe("resumeRun", () => {
  function seedDraft(): AmazonDraft {
    return {
      sku: "S",
      category: "home",
      category_path: ["Home & Kitchen"],
      title: "t",
      bullets: ["b"],
      description: "d",
      images: [{ url: "https://cdn/1.jpg", width: 800, height: 800, alt: null }],
      price: { amount: "19.00", currency: "USD" },
      attributes: {},
    };
  }

  test("drains all approved SKUs and completes", async () => {
    const store = inMemoryRunStore({ idGen: () => "r" });
    const run = await store.createRun({ shop_domain: SHOP, expected_skus: 2 });

    const draftA = { ...seedDraft(), sku: "A" };
    const draftB = { ...seedDraft(), sku: "B" };
    for (const [sku, draft] of [["A", draftA], ["B", draftB]] as const) {
      await store.upsertSku(run.id, {
        sku,
        status: "approved",
        shopify_product: null,
        amazon_draft: draft,
        amazon_draft_url: null,
        error: null,
        updated_at: "t",
      });
    }

    const { filler } = scriptedFiller([
      ok({ sku: "A", amazon_draft_url: "https://x/drafts/A", idempotency_key: "" }),
      ok({ sku: "B", amazon_draft_url: "https://x/drafts/B", idempotency_key: "" }),
    ]);
    const deps = baseDeps({ store, filler });

    const final = await resumeRun(deps, run.id);
    expect(final.status).toBe("completed");
    const skus = await store.listSkus(run.id);
    expect(skus.find((s) => s.sku === "A")?.status).toBe("posted");
    expect(skus.find((s) => s.sku === "B")?.status).toBe("posted");
  });

  test("captcha mid-resume re-pauses the run", async () => {
    const store = inMemoryRunStore({ idGen: () => "r" });
    const run = await store.createRun({ shop_domain: SHOP, expected_skus: 2 });

    const draftA = { ...seedDraft(), sku: "A" };
    const draftB = { ...seedDraft(), sku: "B" };
    for (const [sku, draft] of [["A", draftA], ["B", draftB]] as const) {
      await store.upsertSku(run.id, {
        sku,
        status: "approved",
        shopify_product: null,
        amazon_draft: draft,
        amazon_draft_url: null,
        error: null,
        updated_at: "t",
      });
    }

    const { filler } = scriptedFiller([
      err({ kind: "captcha", sku: "A", message: "still captcha" }),
    ]);
    const deps = baseDeps({ store, filler });

    const final = await resumeRun(deps, run.id);
    expect(final.status).toBe("paused");
    const skus = await store.listSkus(run.id);
    expect(skus.find((s) => s.sku === "A")?.status).toBe("approved");
    // B never got attempted
    expect(skus.find((s) => s.sku === "B")?.status).toBe("approved");
  });

  test("bot_flag mid-resume kills the run", async () => {
    const store = inMemoryRunStore({ idGen: () => "r" });
    const run = await store.createRun({ shop_domain: SHOP, expected_skus: 1 });
    await store.upsertSku(run.id, {
      sku: "A",
      status: "approved",
      shopify_product: null,
      amazon_draft: { ...seedDraft(), sku: "A" },
      amazon_draft_url: null,
      error: null,
      updated_at: "t",
    });
    const { filler } = scriptedFiller([
      err({ kind: "bot_flag", sku: "A", message: "kill-switch" }),
    ]);
    const final = await resumeRun(baseDeps({ store, filler }), run.id);
    expect(final.status).toBe("failed");
  });

  test("leaves ready_for_review SKUs alone, returns running if any remain", async () => {
    const store = inMemoryRunStore({ idGen: () => "r" });
    const run = await store.createRun({ shop_domain: SHOP, expected_skus: 2 });
    await store.upsertSku(run.id, {
      sku: "A",
      status: "approved",
      shopify_product: null,
      amazon_draft: { ...seedDraft(), sku: "A" },
      amazon_draft_url: null,
      error: null,
      updated_at: "t",
    });
    await store.upsertSku(run.id, {
      sku: "B",
      status: "ready_for_review",
      shopify_product: null,
      amazon_draft: { ...seedDraft(), sku: "B" },
      amazon_draft_url: null,
      error: null,
      updated_at: "t",
    });
    const { filler } = scriptedFiller([
      ok({ sku: "A", amazon_draft_url: "https://x/A", idempotency_key: "" }),
    ]);
    const final = await resumeRun(baseDeps({ store, filler }), run.id);
    expect(final.status).toBe("running");
    const b = await store.getSku(run.id, "B");
    expect(b?.status).toBe("ready_for_review");
  });

  test("missing run id throws", async () => {
    const deps = baseDeps({});
    await expect(resumeRun(deps, "nope")).rejects.toThrow();
  });
});

describe("postSku", () => {
  test("missing sku returns skipped", async () => {
    const deps = baseDeps({});
    const run = await deps.store.createRun({ shop_domain: SHOP, expected_skus: 0 });
    const outcome = await postSku(deps, run.id, "MISSING");
    expect(outcome.kind).toBe("skipped");
  });

  test("sku without draft returns skipped", async () => {
    const store = inMemoryRunStore({ idGen: () => "r" });
    const run = await store.createRun({ shop_domain: SHOP, expected_skus: 1 });
    await store.upsertSku(run.id, {
      sku: "SKU-1",
      status: "approved",
      shopify_product: null,
      amazon_draft: null,
      amazon_draft_url: null,
      error: null,
      updated_at: "t",
    });
    const deps = baseDeps({ store });
    const outcome = await postSku(deps, run.id, "SKU-1");
    expect(outcome.kind).toBe("skipped");
    if (outcome.kind === "skipped") expect(outcome.reason).toContain("no draft");
  });

  test("posted outcome transitions sku to posted and records draft url", async () => {
    const store = inMemoryRunStore({ idGen: () => "r" });
    const run = await store.createRun({ shop_domain: SHOP, expected_skus: 1 });
    const draft: AmazonDraft = {
      sku: "SKU-1",
      category: "home",
      category_path: ["Home & Kitchen"],
      title: "t",
      bullets: ["b"],
      description: "d",
      images: [{ url: "https://cdn/1.jpg", width: 800, height: 800, alt: null }],
      price: { amount: "19.00", currency: "USD" },
      attributes: {},
    };
    await store.upsertSku(run.id, {
      sku: "SKU-1",
      status: "approved",
      shopify_product: null,
      amazon_draft: draft,
      amazon_draft_url: null,
      error: null,
      updated_at: "t",
    });
    const { filler } = scriptedFiller([
      ok({
        sku: "SKU-1",
        amazon_draft_url: "https://sellercentral.amazon.com/abis/product/drafts/ABC",
        idempotency_key: "",
      }),
    ]);
    const deps = baseDeps({ store, filler });
    const outcome = await postSku(deps, run.id, "SKU-1");
    expect(outcome.kind).toBe("posted");
    const state = await store.getSku(run.id, "SKU-1");
    expect(state?.status).toBe("posted");
    expect(state?.amazon_draft_url).toContain("drafts/ABC");
  });
});
