import { describe, expect, test } from "bun:test";
import {
  assertV1Complete,
  assessInputQuality,
  err,
  ok,
  type NormalizedProduct,
} from "../../src/schema";

function makeProduct(overrides: Partial<NormalizedProduct> = {}): NormalizedProduct {
  return {
    schema_version: "v1",
    shopify_product_id: "gid://shopify/Product/1",
    title: "Hydrating Vitamin C Facial Serum 30ml",
    description_html: "<p>A lightweight serum with 10% vitamin C for daily use.</p>",
    images: [
      { url: "https://cdn.shop/1.jpg", width: 800, height: 800, alt: null },
    ],
    variants: [
      {
        sku: "SKU-001",
        barcode: null,
        option_values: [],
        price: { amount: "29.00", currency: "USD" },
        inventory_quantity: 10,
      },
    ],
    vendor: "Acme Beauty",
    product_type: "Serum",
    ...overrides,
  };
}

describe("Result helpers", () => {
  test("ok wraps value", () => {
    expect(ok(42)).toEqual({ ok: true, value: 42 });
  });
  test("err wraps error", () => {
    expect(err("bad")).toEqual({ ok: false, error: "bad" });
  });
});

describe("assertV1Complete", () => {
  test("accepts a well-formed product", () => {
    const r = assertV1Complete(makeProduct());
    expect(r.ok).toBe(true);
  });

  test("rejects empty title", () => {
    const r = assertV1Complete(makeProduct({ title: "   " }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("title");
  });

  test("rejects product with no variants", () => {
    const r = assertV1Complete(makeProduct({ variants: [] }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("variants");
  });

  test("rejects product with no images", () => {
    const r = assertV1Complete(makeProduct({ images: [] }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("images");
  });

  test("rejects variant missing SKU", () => {
    const bad = makeProduct();
    bad.variants[0]!.sku = "";
    const r = assertV1Complete(bad);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("SKU");
  });

  test("rejects non-USD currency", () => {
    const bad = makeProduct();
    // @ts-expect-error — deliberately wrong for test
    bad.variants[0]!.price.currency = "EUR";
    const r = assertV1Complete(bad);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("USD");
  });
});

describe("assessInputQuality", () => {
  test("accepts a rich title and description", () => {
    const r = assessInputQuality(makeProduct());
    expect(r.ok).toBe(true);
  });

  test("rejects short title (< 5 words)", () => {
    const r = assessInputQuality(makeProduct({ title: "Red Serum" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("low_quality_input");
  });

  test("strips emoji before counting title words", () => {
    const r = assessInputQuality(
      makeProduct({ title: "🔥 Serum 💧 Bottle ✨" }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("low_quality_input");
  });

  test("rejects short description (< 20 chars after stripping HTML)", () => {
    const r = assessInputQuality(
      makeProduct({ description_html: "<p>short</p>" }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.kind).toBe("low_quality_input");
  });

  test("counts description length after HTML strip", () => {
    const r = assessInputQuality(
      makeProduct({
        description_html: "<div><p>A nicely formatted product description here.</p></div>",
      }),
    );
    expect(r.ok).toBe(true);
  });
});
