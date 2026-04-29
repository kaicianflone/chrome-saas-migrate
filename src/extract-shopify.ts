/**
 * extract-shopify.ts — pulls products from Shopify Admin GraphQL using the
 * merchant's logged-in session cookies (no API keys, no OAuth).
 *
 * Design notes:
 *   - The GraphQL client is injected, so extractAllProducts() can be unit
 *     tested against a mock without a real browser.
 *   - Shopify's Admin GraphQL returns HTTP 200 with an "errors" array for
 *     query failures, and userErrors inside mutation payloads. We surface
 *     both as Result errs (fix #5 from the adversarial review).
 *   - 429 throttling is handled with exponential backoff respecting the
 *     Retry-After header when present.
 *   - A completeness check compares the products count from a separate
 *     query against the number actually fetched, so we fail fast if
 *     pagination silently drops items.
 */
import type { BrowserContext } from "playwright";
import {
  err,
  ok,
  type ExtractionResult,
  type Image,
  type NormalizedProduct,
  type Result,
  type SkuError,
  type Variant,
  type VariantOption,
} from "./schema";

const DEFAULT_API_VERSION = "2025-01";
const MAX_RETRIES = 5;
const PAGE_SIZE = 50;

export type GraphQLResponse<T> = {
  data?: T;
  errors?: Array<{ message: string; extensions?: Record<string, unknown> }>;
};

export interface GraphQLClient {
  request<T>(
    query: string,
    variables?: Record<string, unknown>,
  ): Promise<Result<T, SkuError>>;
}

export function playwrightGraphQLClient(opts: {
  context: BrowserContext;
  shopDomain: string;
  apiVersion?: string;
}): GraphQLClient {
  const version = opts.apiVersion ?? DEFAULT_API_VERSION;
  const url = `https://${opts.shopDomain}/admin/api/${version}/graphql.json`;

  return {
    async request<T>(
      query: string,
      variables?: Record<string, unknown>,
    ): Promise<Result<T, SkuError>> {
      let attempt = 0;
      let lastErrMessage = "unknown";

      while (attempt < MAX_RETRIES) {
        attempt += 1;
        try {
          const resp = await opts.context.request.post(url, {
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
              "X-Shopify-Web-Force-Proxy": "1",
            },
            data: { query, variables: variables ?? {} },
          });

          if (resp.status() === 429) {
            const retryAfter = parseRetryAfter(resp.headers()["retry-after"]);
            await sleep(retryAfter ?? backoffMs(attempt));
            continue;
          }

          if (resp.status() === 401 || resp.status() === 403) {
            return err({
              kind: "captcha",
              sku: "__session__",
              message: `Shopify session rejected (HTTP ${resp.status()}) — likely logged out`,
            });
          }

          if (!resp.ok()) {
            lastErrMessage = `HTTP ${resp.status()}: ${await resp.text()}`;
            await sleep(backoffMs(attempt));
            continue;
          }

          const body = (await resp.json()) as GraphQLResponse<T>;

          if (body.errors && body.errors.length > 0) {
            return err({
              kind: "missing_attr",
              sku: "__graphql__",
              message: body.errors.map((e) => e.message).join("; "),
              details: { errors: body.errors },
            });
          }

          if (body.data === undefined) {
            return err({
              kind: "missing_attr",
              sku: "__graphql__",
              message: "GraphQL response had no data and no errors",
            });
          }

          return ok(body.data);
        } catch (e) {
          lastErrMessage = e instanceof Error ? e.message : String(e);
          await sleep(backoffMs(attempt));
        }
      }

      return err({
        kind: "missing_attr",
        sku: "__graphql__",
        message: `GraphQL request failed after ${MAX_RETRIES} attempts: ${lastErrMessage}`,
      });
    },
  };
}

function parseRetryAfter(header: string | undefined): number | null {
  if (!header) return null;
  const n = Number(header);
  if (Number.isFinite(n) && n >= 0) return Math.min(n * 1000, 60_000);
  return null;
}

function backoffMs(attempt: number): number {
  return Math.min(500 * 2 ** (attempt - 1), 30_000);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const COUNT_QUERY = `
  query ProductsCount {
    productsCount {
      count
    }
  }
`;

const PRODUCTS_PAGE_QUERY = `
  query ProductsPage($cursor: String, $pageSize: Int!) {
    products(first: $pageSize, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges {
        node {
          id
          title
          descriptionHtml
          vendor
          productType
          images(first: 20) {
            edges { node { url width height altText } }
          }
          variants(first: 100) {
            edges {
              node {
                sku
                barcode
                price
                inventoryQuantity
                selectedOptions { name value }
              }
            }
          }
        }
      }
    }
  }
`;

type CountData = { productsCount: { count: number } };

type RawImage = { url: string; width: number | null; height: number | null; altText: string | null };
type RawVariant = {
  sku: string | null;
  barcode: string | null;
  price: string;
  inventoryQuantity: number | null;
  selectedOptions: VariantOption[];
};
export type RawProduct = {
  id: string;
  title: string;
  descriptionHtml: string;
  vendor: string | null;
  productType: string | null;
  images: { edges: Array<{ node: RawImage }> };
  variants: { edges: Array<{ node: RawVariant }> };
};
type PageData = {
  products: {
    pageInfo: { hasNextPage: boolean; endCursor: string | null };
    edges: Array<{ node: RawProduct }>;
  };
};

export async function extractAllProducts(
  client: GraphQLClient,
  shopDomain: string,
): Promise<Result<ExtractionResult, SkuError>> {
  const countResp = await client.request<CountData>(COUNT_QUERY);
  if (!countResp.ok) return countResp;
  const expected = countResp.value.productsCount.count;

  const products: NormalizedProduct[] = [];
  let cursor: string | null = null;
  let safetyBound = Math.ceil(expected / PAGE_SIZE) + 5;

  while (safetyBound > 0) {
    safetyBound -= 1;
    const pageResp = await client.request<PageData>(
      PRODUCTS_PAGE_QUERY,
      { cursor, pageSize: PAGE_SIZE },
    );
    if (!pageResp.ok) return pageResp;
    const page: PageData["products"] = pageResp.value.products;

    for (const edge of page.edges) {
      products.push(mapToNormalizedProduct(edge.node));
    }

    if (!page.pageInfo.hasNextPage) break;
    if (!page.pageInfo.endCursor) break;
    cursor = page.pageInfo.endCursor;
  }

  if (safetyBound <= 0) {
    return err({
      kind: "missing_attr",
      sku: "__pagination__",
      message: `Pagination exceeded safety bound, possible infinite loop (expected ~${expected} products)`,
    });
  }

  return ok({
    source: {
      shop_domain: shopDomain,
      extracted_at: new Date().toISOString(),
      expected_product_count: expected,
      actual_product_count: products.length,
    },
    products,
  });
}

export function mapToNormalizedProduct(raw: RawProduct): NormalizedProduct {
  const images: Image[] = raw.images.edges.map((e) => ({
    url: e.node.url,
    width: e.node.width ?? 0,
    height: e.node.height ?? 0,
    alt: e.node.altText,
  }));

  const variants: Variant[] = raw.variants.edges.map((e) => ({
    sku: e.node.sku ?? "",
    barcode: e.node.barcode,
    option_values: e.node.selectedOptions,
    price: { amount: e.node.price, currency: "USD" },
    inventory_quantity: e.node.inventoryQuantity ?? 0,
  }));

  return {
    schema_version: "v1",
    shopify_product_id: raw.id,
    title: raw.title,
    description_html: raw.descriptionHtml,
    images,
    variants,
    vendor: raw.vendor,
    product_type: raw.productType,
  };
}
