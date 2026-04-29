import { describe, expect, test } from "bun:test";
import {
  buildIdempotencyKey,
  challengeToSkuError,
  defaultTypingDelayMs,
  detectBotChallenge,
  preflightDraft,
  SELECTORS,
} from "../../src/fill-amazon";
import type { AmazonDraft } from "../../src/mapping";

function makeDraft(overrides: Partial<AmazonDraft> = {}): AmazonDraft {
  return {
    sku: "SKU-001",
    category: "home",
    category_path: ["Home & Kitchen", "Kitchen & Dining", "Drinkware", "Mugs"],
    title: "Ceramic Coffee Mug 16oz Matte Black",
    bullets: ["Acme Housewares Mug", "Holds 16oz, dishwasher safe."],
    description: "A heavy-bodied ceramic coffee mug with a matte black finish.",
    images: [{ url: "https://cdn.shop/1.jpg", width: 800, height: 800, alt: null }],
    price: { amount: "19.00", currency: "USD" },
    attributes: {},
    ...overrides,
  };
}

describe("SELECTORS map", () => {
  test("has home selectors populated for v0.1", () => {
    expect(SELECTORS.home.addProductUrl).toContain("sellercentral.amazon.com");
    expect(SELECTORS.home.titleInput).not.toBe("");
    expect(SELECTORS.home.bulletInputs).toHaveLength(5);
    expect(SELECTORS.home.saveAsDraftButton).not.toBe("");
  });

  test("has placeholder entries for unsupported categories (fail-fast in v0.1)", () => {
    expect(SELECTORS.beauty.addProductUrl).toBe("");
    expect(SELECTORS.apparel.addProductUrl).toBe("");
  });

  test("home draftUrlPattern matches Amazon draft URLs", () => {
    expect(SELECTORS.home.draftUrlPattern.test("https://sellercentral.amazon.com/abis/product/drafts/ABC-123")).toBe(true);
    expect(SELECTORS.home.draftUrlPattern.test("https://sellercentral.amazon.com/other")).toBe(false);
  });
});

describe("detectBotChallenge", () => {
  test("detects auth_required by URL", () => {
    expect(
      detectBotChallenge({
        url: "https://sellercentral.amazon.com/ap/signin?next=...",
        html: "<html></html>",
      }),
    ).toBe("auth_required");
  });

  test("detects captcha by URL", () => {
    expect(
      detectBotChallenge({
        url: "https://www.amazon.com/errors/validateCaptcha",
        html: "<html></html>",
      }),
    ).toBe("captcha");
  });

  test("detects captcha by HTML", () => {
    expect(
      detectBotChallenge({
        url: "https://sellercentral.amazon.com/home",
        html: "<p>Enter the characters you see below</p>",
      }),
    ).toBe("captcha");
  });

  test("detects bot_flag on unusual activity page", () => {
    expect(
      detectBotChallenge({
        url: "https://sellercentral.amazon.com/home",
        html: "<p>We detected unusual activity from your account.</p>",
      }),
    ).toBe("bot_flag");
  });

  test("detects bot_flag on generic error page", () => {
    expect(
      detectBotChallenge({
        url: "https://sellercentral.amazon.com/errors/503",
        html: "<html></html>",
      }),
    ).toBe("bot_flag");
  });

  test("detects bot_flag on access denied", () => {
    expect(
      detectBotChallenge({
        url: "https://sellercentral.amazon.com/home",
        html: "<h1>Access Denied</h1>",
      }),
    ).toBe("bot_flag");
  });

  test("returns null for a clean page", () => {
    expect(
      detectBotChallenge({
        url: "https://sellercentral.amazon.com/abis/product/create?productType=BEAUTY",
        html: "<html><body><form>Add a product</form></body></html>",
      }),
    ).toBe(null);
  });

  test("is case-insensitive", () => {
    expect(
      detectBotChallenge({
        url: "https://sellercentral.amazon.com/home",
        html: "<p>UNUSUAL ACTIVITY</p>",
      }),
    ).toBe("bot_flag");
  });
});

describe("challengeToSkuError", () => {
  test("bot_flag maps to SkuError kind bot_flag with kill-switch message", () => {
    const e = challengeToSkuError("bot_flag", "SKU-1", "https://amazon.com/errors/503");
    expect(e.kind).toBe("bot_flag");
    expect(e.message).toContain("kill-switch");
    expect(e.details).toEqual({ url: "https://amazon.com/errors/503" });
  });

  test("captcha maps to SkuError kind captcha (pauseable, not kill)", () => {
    const e = challengeToSkuError("captcha", "SKU-1", "https://amazon.com/cvf/request");
    expect(e.kind).toBe("captcha");
    expect(e.message.toLowerCase()).toContain("captcha");
  });

  test("auth_required maps to SkuError kind captcha with re-auth wording", () => {
    const e = challengeToSkuError("auth_required", "SKU-1", "https://amazon.com/ap/signin");
    expect(e.kind).toBe("captcha");
    expect(e.message.toLowerCase()).toContain("re-auth");
  });
});

describe("buildIdempotencyKey", () => {
  test("is deterministic for same (runId, sku)", () => {
    expect(buildIdempotencyKey("abc", "SKU-1")).toBe(buildIdempotencyKey("abc", "SKU-1"));
  });

  test("differs across SKUs", () => {
    expect(buildIdempotencyKey("abc", "SKU-1")).not.toBe(buildIdempotencyKey("abc", "SKU-2"));
  });

  test("differs across runs", () => {
    expect(buildIdempotencyKey("run-1", "SKU-1")).not.toBe(buildIdempotencyKey("run-2", "SKU-1"));
  });

  test("sanitizes unsafe SKU characters", () => {
    expect(buildIdempotencyKey("abc", "SKU/WITH SLASH")).not.toMatch(/[\/\s]/);
  });

  test("starts with csm- prefix", () => {
    expect(buildIdempotencyKey("abc", "SKU-1")).toMatch(/^csm-/);
  });
});

describe("defaultTypingDelayMs", () => {
  test("returns a value in a human-plausible range", () => {
    for (let i = 0; i < 100; i++) {
      const d = defaultTypingDelayMs();
      expect(d).toBeGreaterThanOrEqual(40);
      expect(d).toBeLessThan(120);
    }
  });
});

describe("preflightDraft", () => {
  test("accepts a well-formed draft", () => {
    expect(preflightDraft(makeDraft()).ok).toBe(true);
  });

  test("rejects empty title", () => {
    const r = preflightDraft(makeDraft({ title: "" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("title");
  });

  test("rejects draft with no bullets", () => {
    const r = preflightDraft(makeDraft({ bullets: [] }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("bullets");
  });

  test("rejects draft with no images", () => {
    const r = preflightDraft(makeDraft({ images: [] }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("images");
  });

  test("rejects zero or negative price", () => {
    const r1 = preflightDraft(makeDraft({ price: { amount: "0", currency: "USD" } }));
    expect(r1.ok).toBe(false);
    const r2 = preflightDraft(makeDraft({ price: { amount: "-5.00", currency: "USD" } }));
    expect(r2.ok).toBe(false);
  });

  test("rejects non-numeric price", () => {
    const r = preflightDraft(makeDraft({ price: { amount: "FREE", currency: "USD" } }));
    expect(r.ok).toBe(false);
  });
});
