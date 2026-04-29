/**
 * NormalizedProduct — the internal representation flowing from
 * extract-shopify.ts through mapping.ts into fill-amazon.ts.
 *
 * Split into V1Required (hard preflight) and V1Optional + V2Extension
 * so we can fail batch preflight on missing fields instead of letting
 * invalid products crash mid-post (Codex finding #9).
 */

export type Money = {
  amount: string;
  currency: "USD";
};

export type Image = {
  url: string;
  width: number;
  height: number;
  alt: string | null;
};

export type VariantOption = {
  name: string;
  value: string;
};

export type Variant = {
  sku: string;
  barcode: string | null;
  option_values: VariantOption[];
  price: Money;
  inventory_quantity: number;
};

export type NormalizedProductV1 = {
  schema_version: "v1";
  shopify_product_id: string;
  title: string;
  description_html: string;
  images: Image[];
  variants: Variant[];
  vendor: string | null;
  product_type: string | null;
};

export type NormalizedProductV2Extension = {
  weight_grams?: number;
  dimensions_cm?: {
    length: number;
    width: number;
    height: number;
  };
  tax_code?: string;
  brand?: string;
  tags?: string[];
};

export type NormalizedProduct = NormalizedProductV1 & NormalizedProductV2Extension;

export type ExtractionSource = {
  shop_domain: string;
  extracted_at: string;
  expected_product_count: number;
  actual_product_count: number;
};

export type ExtractionResult = {
  source: ExtractionSource;
  products: NormalizedProduct[];
};

export type SkuErrorKind =
  | "missing_attr"
  | "captcha"
  | "bot_flag"
  | "category_unresolved"
  | "amazon_reject"
  | "low_quality_input";

export type SkuError = {
  kind: SkuErrorKind;
  sku: string;
  message: string;
  details?: Record<string, unknown>;
};

export type Result<T, E = SkuError> =
  | { ok: true; value: T }
  | { ok: false; error: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

export function assertV1Complete(
  p: NormalizedProduct,
): Result<NormalizedProductV1, SkuError> {
  const primarySku = p.variants[0]?.sku ?? p.shopify_product_id;

  if (!p.title || p.title.trim().length === 0) {
    return err({
      kind: "missing_attr",
      sku: primarySku,
      message: "title is empty",
    });
  }

  if (p.variants.length === 0) {
    return err({
      kind: "missing_attr",
      sku: primarySku,
      message: "product has no variants",
    });
  }

  if (p.images.length === 0) {
    return err({
      kind: "missing_attr",
      sku: primarySku,
      message: "product has no images",
    });
  }

  for (const v of p.variants) {
    if (!v.sku || v.sku.trim().length === 0) {
      return err({
        kind: "missing_attr",
        sku: p.shopify_product_id,
        message: "variant missing SKU",
        details: { variant: v },
      });
    }
    if (v.price.currency !== "USD") {
      return err({
        kind: "missing_attr",
        sku: v.sku,
        message: `currency is ${v.price.currency}, only USD is supported in v0.1`,
      });
    }
  }

  return ok(p);
}

const EMOJI_RX = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu;
const NON_WORD_RX = /[^A-Za-z0-9\s]/g;

export function assessInputQuality(p: NormalizedProduct): Result<null, SkuError> {
  const primarySku = p.variants[0]?.sku ?? p.shopify_product_id;
  const titleClean = p.title.replace(EMOJI_RX, "").replace(NON_WORD_RX, " ").trim();
  const wordCount = titleClean.split(/\s+/).filter(Boolean).length;

  if (wordCount < 5) {
    return err({
      kind: "low_quality_input",
      sku: primarySku,
      message: `title has only ${wordCount} non-emoji words (need >= 5)`,
      details: { title: p.title },
    });
  }

  const descText = p.description_html.replace(/<[^>]+>/g, "").trim();
  if (descText.length < 20) {
    return err({
      kind: "low_quality_input",
      sku: primarySku,
      message: `description has only ${descText.length} chars (need >= 20)`,
    });
  }

  return ok(null);
}
