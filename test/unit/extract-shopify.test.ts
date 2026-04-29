import { describe, expect, test } from "bun:test";
import {
  extractAllProducts,
  mapToNormalizedProduct,
  type GraphQLClient,
  type RawProduct,
} from "../../src/extract-shopify";
import { err, ok, type Result, type SkuError } from "../../src/schema";

function makeRawProduct(id: string, title: string): RawProduct {
  return {
    id,
    title,
    descriptionHtml: `<p>Description for ${title}.</p>`,
    vendor: "Acme",
    productType: "Serum",
    images: {
      edges: [
        {
          node: {
            url: `https://cdn.shop/${id}.jpg`,
            width: 800,
            height: 800,
            altText: null,
          },
        },
      ],
    },
    variants: {
      edges: [
        {
          node: {
            sku: `SKU-${id}`,
            barcode: null,
            price: "29.00",
            inventoryQuantity: 5,
            selectedOptions: [{ name: "Size", value: "30ml" }],
          },
        },
      ],
    },
  };
}

type MockResponse = Result<unknown, SkuError>;

function mockClient(responses: MockResponse[]): GraphQLClient & { callCount: () => number } {
  let i = 0;
  return {
    callCount: () => i,
    async request<T>(): Promise<Result<T, SkuError>> {
      const r = responses[i];
      i += 1;
      if (!r) throw new Error(`mock client: no response queued for call ${i}`);
      return r as Result<T, SkuError>;
    },
  };
}

describe("mapToNormalizedProduct", () => {
  test("maps GraphQL shape to NormalizedProduct", () => {
    const out = mapToNormalizedProduct(makeRawProduct("1", "Serum A"));
    expect(out.schema_version).toBe("v1");
    expect(out.shopify_product_id).toBe("1");
    expect(out.title).toBe("Serum A");
    expect(out.images).toHaveLength(1);
    expect(out.variants[0]!.sku).toBe("SKU-1");
    expect(out.variants[0]!.price).toEqual({ amount: "29.00", currency: "USD" });
    expect(out.variants[0]!.option_values).toEqual([{ name: "Size", value: "30ml" }]);
  });

  test("handles null sku and null inventoryQuantity", () => {
    const raw = makeRawProduct("2", "Serum B");
    raw.variants.edges[0]!.node.sku = null;
    raw.variants.edges[0]!.node.inventoryQuantity = null;
    const out = mapToNormalizedProduct(raw);
    expect(out.variants[0]!.sku).toBe("");
    expect(out.variants[0]!.inventory_quantity).toBe(0);
  });

  test("handles null image width/height", () => {
    const raw = makeRawProduct("3", "Serum C");
    raw.images.edges[0]!.node.width = null;
    raw.images.edges[0]!.node.height = null;
    const out = mapToNormalizedProduct(raw);
    expect(out.images[0]!.width).toBe(0);
    expect(out.images[0]!.height).toBe(0);
  });
});

describe("extractAllProducts", () => {
  test("single page with 2 products", async () => {
    const client = mockClient([
      ok({ productsCount: { count: 2 } }),
      ok({
        products: {
          pageInfo: { hasNextPage: false, endCursor: null },
          edges: [
            { node: makeRawProduct("1", "Serum A") },
            { node: makeRawProduct("2", "Serum B") },
          ],
        },
      }),
    ]);

    const result = await extractAllProducts(client, "testshop.myshopify.com");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.source.expected_product_count).toBe(2);
    expect(result.value.source.actual_product_count).toBe(2);
    expect(result.value.products).toHaveLength(2);
    expect(result.value.source.shop_domain).toBe("testshop.myshopify.com");
  });

  test("paginates through multiple pages", async () => {
    const client = mockClient([
      ok({ productsCount: { count: 3 } }),
      ok({
        products: {
          pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
          edges: [
            { node: makeRawProduct("1", "Serum A") },
            { node: makeRawProduct("2", "Serum B") },
          ],
        },
      }),
      ok({
        products: {
          pageInfo: { hasNextPage: false, endCursor: "cursor-2" },
          edges: [{ node: makeRawProduct("3", "Serum C") }],
        },
      }),
    ]);

    const result = await extractAllProducts(client, "testshop.myshopify.com");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.products).toHaveLength(3);
    expect(result.value.source.actual_product_count).toBe(3);
    expect(client.callCount()).toBe(3);
  });

  test("propagates error from count query", async () => {
    const client = mockClient([
      err({ kind: "captcha", sku: "__session__", message: "logged out" }),
    ]);

    const result = await extractAllProducts(client, "testshop.myshopify.com");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("captcha");
  });

  test("propagates error from page query", async () => {
    const client = mockClient([
      ok({ productsCount: { count: 5 } }),
      err({
        kind: "missing_attr",
        sku: "__graphql__",
        message: "Field 'products' doesn't exist",
      }),
    ]);

    const result = await extractAllProducts(client, "testshop.myshopify.com");
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.message).toContain("products");
  });

  test("completeness fields disagree when pagination drops items", async () => {
    const client = mockClient([
      ok({ productsCount: { count: 10 } }),
      ok({
        products: {
          pageInfo: { hasNextPage: false, endCursor: null },
          edges: [{ node: makeRawProduct("1", "Only One") }],
        },
      }),
    ]);

    const result = await extractAllProducts(client, "testshop.myshopify.com");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.source.expected_product_count).toBe(10);
    expect(result.value.source.actual_product_count).toBe(1);
  });
});
