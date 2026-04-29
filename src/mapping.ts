/**
 * mapping.ts — Shopify NormalizedProduct -> Amazon AmazonDraft.
 *
 * Split into:
 *   - Deterministic transforms: title cleanup, HTML-to-text, bullet
 *     derivation, image ordering, price selection. Pure, tested here.
 *   - Category resolution: injected via CategoryResolver interface.
 *     The real implementation (Haiku 4.5, two-pass, 0.7 confidence
 *     gate) lives in category-resolver.ts and is covered by the
 *     150-SKU LLM eval, not unit tests.
 *
 * v0.1 scope gate: only "home" category passes through. Beauty
 * is gated on Amazon (Skin Care Topicals, Makeup, Fragrance all
 * need category + brand approval) so its drafts are un-publishable
 * for most sellers. Apparel comes later. Unsupported categories
 * return a category_unresolved error so we fail fast in preflight
 * instead of letting the user wait through a no-op run.
 */
import {
  err,
  ok,
  type Image,
  type Money,
  type NormalizedProductV1,
  type Result,
  type SkuError,
} from "./schema";

export type AmazonCategory = "beauty" | "apparel" | "home";

export const V1_SUPPORTED_CATEGORIES: ReadonlySet<AmazonCategory> = new Set([
  "home",
]);

export type CategoryResolution = {
  category: AmazonCategory;
  path: string[];
  confidence: number;
};

export interface CategoryResolver {
  resolve(
    product: NormalizedProductV1,
  ): Promise<Result<CategoryResolution, SkuError>>;
}

export type AmazonDraft = {
  sku: string;
  category: AmazonCategory;
  category_path: string[];
  title: string;
  bullets: string[];
  description: string;
  images: Image[];
  price: Money;
  attributes: Record<string, string>;
};

export const CONFIDENCE_GATE = 0.7;
export const AMAZON_TITLE_MAX = 200;
export const AMAZON_DESCRIPTION_MAX = 2000;
export const AMAZON_BULLET_MAX = 500;
export const AMAZON_BULLET_COUNT = 5;

const EMOJI_RX = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu;
const PROMO_RX = /\b(free shipping|sale|new|hot|best seller|limited time|buy now|click here|\$\d+\s*off)\b/gi;
const WHITESPACE_RX = /\s+/g;

export async function mapProductToAmazonDraft(
  product: NormalizedProductV1,
  resolver: CategoryResolver,
): Promise<Result<AmazonDraft, SkuError>> {
  const primarySku = product.variants[0]?.sku ?? product.shopify_product_id;

  const resolution = await resolver.resolve(product);
  if (!resolution.ok) return resolution;

  if (resolution.value.confidence < CONFIDENCE_GATE) {
    return err({
      kind: "category_unresolved",
      sku: primarySku,
      message: `category confidence ${resolution.value.confidence.toFixed(2)} below gate ${CONFIDENCE_GATE}`,
      details: {
        proposed_category: resolution.value.category,
        proposed_path: resolution.value.path,
      },
    });
  }

  if (!V1_SUPPORTED_CATEGORIES.has(resolution.value.category)) {
    return err({
      kind: "category_unresolved",
      sku: primarySku,
      message: `category "${resolution.value.category}" not supported in v0.1 (home & kitchen only)`,
      details: { proposed_path: resolution.value.path },
    });
  }

  const firstVariant = product.variants[0];
  if (!firstVariant) {
    return err({
      kind: "missing_attr",
      sku: primarySku,
      message: "product has no variants after preflight — this should not happen",
    });
  }

  return ok({
    sku: firstVariant.sku,
    category: resolution.value.category,
    category_path: resolution.value.path,
    title: cleanTitle(product.title),
    bullets: deriveBullets(product),
    description: htmlToText(product.description_html, AMAZON_DESCRIPTION_MAX),
    images: orderImages(product.images),
    price: firstVariant.price,
    attributes: {},
  });
}

export function cleanTitle(raw: string): string {
  const noEmoji = raw.replace(EMOJI_RX, "");
  const noPromo = noEmoji.replace(PROMO_RX, "");
  const collapsed = noPromo.replace(WHITESPACE_RX, " ").trim();
  if (collapsed.length <= AMAZON_TITLE_MAX) return collapsed;
  const truncated = collapsed.slice(0, AMAZON_TITLE_MAX);
  const lastSpace = truncated.lastIndexOf(" ");
  return lastSpace > AMAZON_TITLE_MAX * 0.7
    ? truncated.slice(0, lastSpace)
    : truncated;
}

export function htmlToText(html: string, maxLen = AMAZON_DESCRIPTION_MAX): string {
  const withBreaks = html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p\s*>/gi, "\n\n")
    .replace(/<\/li\s*>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ");
  const stripped = withBreaks.replace(/<[^>]+>/g, "");
  const decoded = decodeBasicEntities(stripped);
  const collapsed = decoded.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  return collapsed.length <= maxLen ? collapsed : collapsed.slice(0, maxLen).trimEnd();
}

function decodeBasicEntities(s: string): string {
  return s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

export function deriveBullets(product: NormalizedProductV1): string[] {
  const bullets: string[] = [];

  if (product.vendor && product.product_type) {
    bullets.push(`${product.vendor} ${product.product_type}`.slice(0, AMAZON_BULLET_MAX));
  } else if (product.vendor) {
    bullets.push(`By ${product.vendor}`.slice(0, AMAZON_BULLET_MAX));
  } else if (product.product_type) {
    bullets.push(product.product_type.slice(0, AMAZON_BULLET_MAX));
  }

  const descText = htmlToText(product.description_html, 10_000);
  const sentences = splitSentences(descText);
  for (const s of sentences) {
    if (bullets.length >= AMAZON_BULLET_COUNT) break;
    const cleaned = s.trim();
    if (cleaned.length < 10) continue;
    bullets.push(cleaned.slice(0, AMAZON_BULLET_MAX));
  }

  return bullets.slice(0, AMAZON_BULLET_COUNT);
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+(?=[A-Z])/)
    .flatMap((chunk) => chunk.split(/\n+/))
    .map((s) => s.trim())
    .filter(Boolean);
}

export function orderImages(images: Image[]): Image[] {
  const sized = images.filter((img) => img.width >= 500 && img.height >= 500);
  const fallback = images.filter((img) => img.width < 500 || img.height < 500);
  return [...sized, ...fallback].slice(0, 9);
}
