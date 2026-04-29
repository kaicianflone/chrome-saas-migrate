import { describe, expect, test } from "bun:test";
import {
  cleanTitle,
  CONFIDENCE_GATE,
  deriveBullets,
  htmlToText,
  mapProductToAmazonDraft,
  orderImages,
  type CategoryResolver,
  type CategoryResolution,
} from "../../src/mapping";
import {
  err,
  ok,
  type Image,
  type NormalizedProductV1,
  type Result,
  type SkuError,
} from "../../src/schema";

function makeProduct(overrides: Partial<NormalizedProductV1> = {}): NormalizedProductV1 {
  return {
    schema_version: "v1",
    shopify_product_id: "gid://shopify/Product/1",
    title: "Hydrating Vitamin C Facial Serum 30ml",
    description_html:
      "<p>A lightweight serum with 10% vitamin C for daily use.</p><p>Safe for sensitive skin.</p>",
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

function fixedResolver(resolution: Result<CategoryResolution, SkuError>): CategoryResolver {
  return { resolve: async () => resolution };
}

describe("cleanTitle", () => {
  test("strips emoji", () => {
    expect(cleanTitle("🔥 Vitamin C Serum 30ml ✨")).toBe("Vitamin C Serum 30ml");
  });

  test("strips promotional phrases", () => {
    expect(cleanTitle("FREE SHIPPING Vitamin C Serum SALE")).toMatch(/Vitamin C Serum/);
    expect(cleanTitle("FREE SHIPPING Vitamin C Serum SALE")).not.toMatch(/FREE SHIPPING/i);
  });

  test("collapses whitespace", () => {
    expect(cleanTitle("Vitamin  C    Serum\n30ml")).toBe("Vitamin C Serum 30ml");
  });

  test("truncates at word boundary when over 200 chars", () => {
    const long = "Vitamin C Serum for Face ".repeat(20);
    const out = cleanTitle(long);
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out.endsWith(" ")).toBe(false);
  });
});

describe("htmlToText", () => {
  test("strips tags and preserves paragraphs", () => {
    const out = htmlToText("<p>First.</p><p>Second.</p>");
    expect(out).toContain("First.");
    expect(out).toContain("Second.");
    expect(out).not.toContain("<");
  });

  test("converts <br> to newline", () => {
    expect(htmlToText("Line one<br>Line two")).toBe("Line one\nLine two");
  });

  test("decodes basic HTML entities", () => {
    expect(htmlToText("<p>Tea &amp; Coffee</p>")).toBe("Tea & Coffee");
  });

  test("formats <li> as bullets", () => {
    const out = htmlToText("<ul><li>First</li><li>Second</li></ul>");
    expect(out).toContain("- First");
    expect(out).toContain("- Second");
  });

  test("truncates at max length", () => {
    const long = "a".repeat(3000);
    expect(htmlToText(`<p>${long}</p>`, 100).length).toBe(100);
  });
});

describe("orderImages", () => {
  test("prefers images >= 500x500", () => {
    const images: Image[] = [
      { url: "small.jpg", width: 100, height: 100, alt: null },
      { url: "big.jpg", width: 1000, height: 1000, alt: null },
    ];
    const out = orderImages(images);
    expect(out[0]!.url).toBe("big.jpg");
    expect(out[1]!.url).toBe("small.jpg");
  });

  test("caps at 9 images (Amazon limit)", () => {
    const images: Image[] = Array.from({ length: 15 }, (_, i) => ({
      url: `img-${i}.jpg`,
      width: 800,
      height: 800,
      alt: null,
    }));
    expect(orderImages(images)).toHaveLength(9);
  });
});

describe("deriveBullets", () => {
  test("combines vendor and product_type in first bullet", () => {
    const bullets = deriveBullets(makeProduct());
    expect(bullets[0]).toBe("Acme Beauty Serum");
  });

  test("derives subsequent bullets from description sentences", () => {
    const bullets = deriveBullets(makeProduct());
    expect(bullets.length).toBeGreaterThanOrEqual(2);
    expect(bullets[1]).toContain("vitamin C");
  });

  test("caps at 5 bullets", () => {
    const product = makeProduct({
      description_html:
        "<p>One sentence here.</p><p>Two sentence here.</p><p>Three sentence here.</p>" +
        "<p>Four sentence here.</p><p>Five sentence here.</p><p>Six sentence here.</p>" +
        "<p>Seven sentence here.</p>",
    });
    expect(deriveBullets(product).length).toBeLessThanOrEqual(5);
  });

  test("handles missing vendor and product_type", () => {
    const product = makeProduct({ vendor: null, product_type: null });
    const bullets = deriveBullets(product);
    expect(bullets.length).toBeGreaterThan(0);
    expect(bullets[0]).not.toContain("null");
  });
});

describe("mapProductToAmazonDraft", () => {
  const homeOk: CategoryResolution = {
    category: "home",
    path: ["Home & Kitchen", "Kitchen & Dining", "Drinkware", "Mugs"],
    confidence: 0.92,
  };

  test("produces a valid draft for a home product", async () => {
    const resolver = fixedResolver(ok(homeOk));
    const result = await mapProductToAmazonDraft(makeProduct(), resolver);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.sku).toBe("SKU-001");
    expect(result.value.category).toBe("home");
    expect(result.value.category_path).toEqual(homeOk.path);
    expect(result.value.title).toBe("Hydrating Vitamin C Facial Serum 30ml");
    expect(result.value.bullets.length).toBeGreaterThan(0);
    expect(result.value.images).toHaveLength(1);
    expect(result.value.price).toEqual({ amount: "29.00", currency: "USD" });
  });

  test("rejects low-confidence resolution", async () => {
    const resolver = fixedResolver(
      ok({ ...homeOk, confidence: CONFIDENCE_GATE - 0.1 }),
    );
    const result = await mapProductToAmazonDraft(makeProduct(), resolver);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("category_unresolved");
    expect(result.error.message).toContain("below gate");
  });

  test("rejects non-home category in v0.1", async () => {
    const resolver = fixedResolver(
      ok({ category: "apparel", path: ["Clothing"], confidence: 0.95 }),
    );
    const result = await mapProductToAmazonDraft(makeProduct(), resolver);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("category_unresolved");
    expect(result.error.message).toContain("v0.1");
  });

  test("rejects beauty explicitly (gated on Amazon, un-publishable drafts)", async () => {
    const resolver = fixedResolver(
      ok({ category: "beauty", path: ["Beauty", "Skin Care"], confidence: 0.95 }),
    );
    const result = await mapProductToAmazonDraft(makeProduct(), resolver);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("category_unresolved");
  });

  test("propagates resolver error", async () => {
    const resolver = fixedResolver(
      err({
        kind: "category_unresolved",
        sku: "SKU-001",
        message: "llm returned garbage",
      }),
    );
    const result = await mapProductToAmazonDraft(makeProduct(), resolver);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain("garbage");
  });

  test("draft.sku comes from the first variant, not shopify_product_id", async () => {
    const product = makeProduct();
    product.variants[0]!.sku = "MERCHANT-SKU-42";
    const resolver = fixedResolver(ok(homeOk));
    const result = await mapProductToAmazonDraft(product, resolver);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.sku).toBe("MERCHANT-SKU-42");
  });
});
