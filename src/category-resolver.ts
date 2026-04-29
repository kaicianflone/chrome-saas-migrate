/**
 * category-resolver.ts — two-pass Amazon category resolution via Haiku 4.5.
 *
 * Split into:
 *   - twoPassResolver(classifier): pure two-pass logic. Pass 1 asks for
 *     top-3 candidates. If the best candidate's confidence meets the
 *     gate, we return it. Otherwise Pass 2 re-asks with its own
 *     pass-1 candidates plus extra product context, then returns that
 *     pick even if still below the gate (the mapper's confidence gate
 *     will convert low-confidence results into category_unresolved).
 *   - haikuClassifier(opts): real Haiku 4.5 integration with forced
 *     tool use for structured output and prompt caching on the 8k-token
 *     browse tree. Covered by the 150-SKU LLM eval, not unit tests.
 */
import type Anthropic from "@anthropic-ai/sdk";
import {
  err,
  ok,
  type NormalizedProductV1,
  type Result,
  type SkuError,
} from "./schema";
import {
  CONFIDENCE_GATE,
  type AmazonCategory,
  type CategoryResolution,
  type CategoryResolver,
} from "./mapping";

export type ClassifierOutput = {
  candidates: CategoryResolution[];
};

export interface Classifier {
  classify(
    product: NormalizedProductV1,
    priorCandidates?: CategoryResolution[],
  ): Promise<Result<ClassifierOutput, SkuError>>;
}

export function twoPassResolver(classifier: Classifier): CategoryResolver {
  return {
    async resolve(product: NormalizedProductV1) {
      const primarySku = product.variants[0]?.sku ?? product.shopify_product_id;

      const pass1 = await classifier.classify(product);
      if (!pass1.ok) return pass1;
      if (pass1.value.candidates.length === 0) {
        return err({
          kind: "category_unresolved",
          sku: primarySku,
          message: "pass 1 returned no candidates",
        });
      }

      const best1 = pickBest(pass1.value.candidates);
      if (best1.confidence >= CONFIDENCE_GATE) return ok(best1);

      const pass2 = await classifier.classify(product, pass1.value.candidates);
      if (!pass2.ok) return pass2;
      if (pass2.value.candidates.length === 0) {
        return err({
          kind: "category_unresolved",
          sku: primarySku,
          message: "pass 2 returned no candidates",
          details: { pass1_candidates: pass1.value.candidates },
        });
      }

      return ok(pickBest(pass2.value.candidates));
    },
  };
}

function pickBest(candidates: CategoryResolution[]): CategoryResolution {
  return candidates.reduce((best, c) => (c.confidence > best.confidence ? c : best));
}

const HAIKU_MODEL = "claude-haiku-4-5-20251001";
const CLASSIFY_TOOL_NAME = "propose_category";
const CATEGORY_ENUM: AmazonCategory[] = ["beauty", "apparel", "home"];

const CLASSIFY_TOOL = {
  name: CLASSIFY_TOOL_NAME,
  description:
    "Return ranked Amazon category candidates for the product. Always return between 1 and 3 candidates, ordered most-likely first.",
  input_schema: {
    type: "object" as const,
    properties: {
      candidates: {
        type: "array",
        items: {
          type: "object",
          properties: {
            category: { type: "string", enum: CATEGORY_ENUM },
            path: {
              type: "array",
              items: { type: "string" },
              description:
                "Exact category path from the provided taxonomy, from top-level down to leaf.",
            },
            confidence: {
              type: "number",
              minimum: 0,
              maximum: 1,
              description:
                "0.9+ obvious, 0.7-0.9 likely, 0.5-0.7 possible, <0.5 guessing.",
            },
          },
          required: ["category", "path", "confidence"],
        },
        minItems: 1,
        maxItems: 3,
      },
    },
    required: ["candidates"],
  },
};

export type HaikuClassifierOpts = {
  client: Anthropic;
  browseTree: string;
  model?: string;
};

export function haikuClassifier(opts: HaikuClassifierOpts): Classifier {
  const model = opts.model ?? HAIKU_MODEL;
  const systemBlocks = [
    {
      type: "text" as const,
      text: buildSystemPrompt(opts.browseTree),
      cache_control: { type: "ephemeral" as const, ttl: "1h" as const },
    },
  ];

  return {
    async classify(product, priorCandidates) {
      const userMessage = priorCandidates
        ? buildPass2UserPrompt(product, priorCandidates)
        : buildPass1UserPrompt(product);

      try {
        const resp = await opts.client.messages.create({
          model,
          max_tokens: 1024,
          system: systemBlocks,
          tools: [CLASSIFY_TOOL],
          tool_choice: { type: "tool", name: CLASSIFY_TOOL_NAME },
          messages: [{ role: "user", content: userMessage }],
        });

        return parseClassifierResponse(resp, product);
      } catch (e) {
        const primarySku = product.variants[0]?.sku ?? product.shopify_product_id;
        return err({
          kind: "category_unresolved",
          sku: primarySku,
          message: `Haiku classifier failed: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
    },
  };
}

function buildSystemPrompt(browseTree: string): string {
  return `You are an Amazon category classifier for a Shopify-to-Amazon migration tool.

Rules:
- Only classify into these top-level categories: home, apparel, beauty. The v0.1 tool will only actually post home products, but we still want all three so products outside home get routed to "this isn't home" rather than being misfiled into home.
- If a product does not fit any of these, still return your best guess(es) with low confidence so the user gets a signal rather than an empty list.
- The "path" field must be an exact path from the taxonomy below, from top-level down to the leaf. Do not invent paths.
- Confidence should be calibrated: 0.9+ means obvious (the product text literally names the category), 0.7-0.9 means likely, 0.5-0.7 means possible, below 0.5 means guessing.
- If the merchant-supplied title and description are vague (e.g., "Blue Bottle"), return your best guesses but keep confidence low.

Amazon taxonomy (truncated to v0.1 supported categories):

${browseTree}

Respond only via the propose_category tool.`;
}

function buildPass1UserPrompt(product: NormalizedProductV1): string {
  const descSnippet = plainSnippet(product.description_html, 500);
  return [
    "Classify this product.",
    "",
    `Title: ${product.title}`,
    `Vendor: ${product.vendor ?? "(none)"}`,
    `Product type: ${product.product_type ?? "(none)"}`,
    `Description: ${descSnippet}`,
  ].join("\n");
}

function buildPass2UserPrompt(
  product: NormalizedProductV1,
  priorCandidates: CategoryResolution[],
): string {
  const descFull = plainSnippet(product.description_html, 2000);
  const variantSummary = product.variants
    .slice(0, 5)
    .map(
      (v) =>
        `${v.sku} (${v.option_values.map((o) => `${o.name}=${o.value}`).join(", ") || "no options"}) $${v.price.amount}`,
    )
    .join("; ");
  const altText = product.images
    .map((i) => i.alt)
    .filter((a): a is string => typeof a === "string" && a.length > 0)
    .slice(0, 5)
    .join(" | ");

  const priorList = priorCandidates
    .map((c, i) => `${i + 1}. ${c.path.join(" > ")} (confidence ${c.confidence.toFixed(2)})`)
    .join("\n");

  return [
    "Re-classify with more context. You were uncertain on the first pass.",
    "",
    `Title: ${product.title}`,
    `Vendor: ${product.vendor ?? "(none)"}`,
    `Product type: ${product.product_type ?? "(none)"}`,
    `Description: ${descFull}`,
    `Variants: ${variantSummary || "(none)"}`,
    `Image alt text: ${altText || "(none)"}`,
    "",
    "Your own pass-1 candidates were:",
    priorList,
    "",
    "Return your single best answer (you may also include 1-2 alternates) with a properly calibrated confidence. If still uncertain, keep confidence below 0.7 so the product is flagged for user review.",
  ].join("\n");
}

function plainSnippet(html: string, maxLen: number): string {
  const stripped = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return stripped.length <= maxLen ? stripped : `${stripped.slice(0, maxLen)}...`;
}

function parseClassifierResponse(
  resp: Anthropic.Messages.Message,
  product: NormalizedProductV1,
): Result<ClassifierOutput, SkuError> {
  const primarySku = product.variants[0]?.sku ?? product.shopify_product_id;
  const toolBlock = resp.content.find(
    (b): b is Anthropic.Messages.ToolUseBlock =>
      b.type === "tool_use" && b.name === CLASSIFY_TOOL_NAME,
  );
  if (!toolBlock) {
    return err({
      kind: "category_unresolved",
      sku: primarySku,
      message: "Haiku did not call the propose_category tool",
      details: { stop_reason: resp.stop_reason },
    });
  }

  const input = toolBlock.input as {
    candidates?: Array<{
      category?: string;
      path?: unknown;
      confidence?: unknown;
    }>;
  };
  if (!input.candidates || !Array.isArray(input.candidates)) {
    return err({
      kind: "category_unresolved",
      sku: primarySku,
      message: "Haiku returned malformed candidates",
      details: { raw: toolBlock.input },
    });
  }

  const parsed: CategoryResolution[] = [];
  for (const c of input.candidates) {
    if (
      typeof c.category !== "string" ||
      !CATEGORY_ENUM.includes(c.category as AmazonCategory) ||
      !Array.isArray(c.path) ||
      !c.path.every((p): p is string => typeof p === "string") ||
      typeof c.confidence !== "number" ||
      Number.isNaN(c.confidence)
    ) {
      continue;
    }
    parsed.push({
      category: c.category as AmazonCategory,
      path: c.path,
      confidence: Math.max(0, Math.min(1, c.confidence)),
    });
  }

  if (parsed.length === 0) {
    return err({
      kind: "category_unresolved",
      sku: primarySku,
      message: "Haiku returned no valid candidates after validation",
      details: { raw: toolBlock.input },
    });
  }

  return ok({ candidates: parsed });
}
