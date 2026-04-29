import { describe, expect, test } from "bun:test";
import {
  twoPassResolver,
  type Classifier,
  type ClassifierOutput,
} from "../../src/category-resolver";
import type { CategoryResolution } from "../../src/mapping";
import {
  err,
  ok,
  type NormalizedProductV1,
  type Result,
  type SkuError,
} from "../../src/schema";

function makeProduct(): NormalizedProductV1 {
  return {
    schema_version: "v1",
    shopify_product_id: "gid://shopify/Product/1",
    title: "Ceramic Coffee Mug 16oz",
    description_html: "<p>Heavy-bodied ceramic mug with matte black finish.</p>",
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
  };
}

function makeClassifier(
  pass1Return: Result<ClassifierOutput, SkuError>,
  pass2Return?: Result<ClassifierOutput, SkuError>,
) {
  const calls: Array<{
    product: NormalizedProductV1;
    priorCandidates: CategoryResolution[] | undefined;
  }> = [];
  const classifier: Classifier = {
    async classify(product, priorCandidates) {
      calls.push({ product, priorCandidates });
      if (calls.length === 1) return pass1Return;
      if (calls.length === 2 && pass2Return) return pass2Return;
      throw new Error(`classifier called more than expected (call ${calls.length})`);
    },
  };
  return { classifier, calls };
}

describe("twoPassResolver", () => {
  test("high-confidence pass 1 returns without calling pass 2", async () => {
    const { classifier, calls } = makeClassifier(
      ok({
        candidates: [
          { category: "home", path: ["Home & Kitchen", "Kitchen & Dining", "Drinkware", "Mugs"], confidence: 0.93 },
          { category: "home", path: ["Home & Kitchen", "Kitchen & Dining"], confidence: 0.6 },
        ],
      }),
    );

    const result = await twoPassResolver(classifier).resolve(makeProduct());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.confidence).toBe(0.93);
    expect(result.value.path).toEqual(["Home & Kitchen", "Kitchen & Dining", "Drinkware", "Mugs"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.priorCandidates).toBeUndefined();
  });

  test("low-confidence pass 1 escalates to pass 2", async () => {
    const pass1Candidates: CategoryResolution[] = [
      { category: "home", path: ["Home & Kitchen", "Kitchen & Dining"], confidence: 0.55 },
      { category: "beauty", path: ["Beauty", "Bath"], confidence: 0.35 },
    ];
    const { classifier, calls } = makeClassifier(
      ok({ candidates: pass1Candidates }),
      ok({
        candidates: [
          { category: "home", path: ["Home & Kitchen", "Kitchen & Dining", "Drinkware", "Mugs"], confidence: 0.88 },
        ],
      }),
    );

    const result = await twoPassResolver(classifier).resolve(makeProduct());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.confidence).toBe(0.88);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.priorCandidates).toEqual(pass1Candidates);
  });

  test("pass 2 still low-confidence surfaces result (mapper gate rejects it)", async () => {
    const { classifier, calls } = makeClassifier(
      ok({ candidates: [{ category: "home", path: ["Home & Kitchen"], confidence: 0.4 }] }),
      ok({ candidates: [{ category: "home", path: ["Home & Kitchen"], confidence: 0.5 }] }),
    );

    const result = await twoPassResolver(classifier).resolve(makeProduct());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.confidence).toBe(0.5);
    expect(calls).toHaveLength(2);
  });

  test("pass 1 error short-circuits", async () => {
    const { classifier, calls } = makeClassifier(
      err({ kind: "category_unresolved", sku: "SKU-1", message: "API down" }),
    );

    const result = await twoPassResolver(classifier).resolve(makeProduct());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain("API down");
    expect(calls).toHaveLength(1);
  });

  test("pass 2 error surfaces", async () => {
    const { classifier, calls } = makeClassifier(
      ok({ candidates: [{ category: "home", path: ["Home & Kitchen"], confidence: 0.5 }] }),
      err({ kind: "category_unresolved", sku: "SKU-1", message: "pass 2 timeout" }),
    );

    const result = await twoPassResolver(classifier).resolve(makeProduct());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain("timeout");
    expect(calls).toHaveLength(2);
  });

  test("pass 1 empty candidates fails without calling pass 2", async () => {
    const { classifier, calls } = makeClassifier(ok({ candidates: [] }));

    const result = await twoPassResolver(classifier).resolve(makeProduct());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("category_unresolved");
    expect(result.error.message).toContain("pass 1");
    expect(calls).toHaveLength(1);
  });

  test("pass 2 empty candidates fails with pass 1 details attached", async () => {
    const pass1Candidates: CategoryResolution[] = [
      { category: "home", path: ["Home & Kitchen"], confidence: 0.4 },
    ];
    const { classifier } = makeClassifier(
      ok({ candidates: pass1Candidates }),
      ok({ candidates: [] }),
    );

    const result = await twoPassResolver(classifier).resolve(makeProduct());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("category_unresolved");
    expect(result.error.message).toContain("pass 2");
    expect(result.error.details).toEqual({ pass1_candidates: pass1Candidates });
  });

  test("picks highest-confidence candidate, not first", async () => {
    const { classifier } = makeClassifier(
      ok({
        candidates: [
          { category: "home", path: ["Home & Kitchen"], confidence: 0.71 },
          { category: "home", path: ["Home & Kitchen", "Kitchen & Dining"], confidence: 0.9 },
          { category: "home", path: ["Home & Kitchen", "Bedding"], confidence: 0.75 },
        ],
      }),
    );

    const result = await twoPassResolver(classifier).resolve(makeProduct());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.confidence).toBe(0.9);
    expect(result.value.path).toEqual(["Home & Kitchen", "Kitchen & Dining"]);
  });
});
