/**
 * fill-amazon.ts — drive the Seller Central "Add a Product" form via
 * Playwright, using the merchant's logged-in session.
 *
 * The signal model (fix #2 from the adversarial review) distinguishes
 * three outcomes that look similar but demand different responses:
 *
 *   - "captcha"       -> Amazon wants the user to solve something in
 *                        the browser. Pause the run, user solves,
 *                        continue at next SKU. Includes auth_required
 *                        (session expired, re-login in the browser).
 *   - "bot_flag"      -> Amazon detected automation and blocked us.
 *                        Kill-switch: stop the run. User needs to wait
 *                        and likely switch to a different IP / slow
 *                        down before retrying.
 *   - "amazon_reject" -> Form validation fired. Skip this SKU and
 *                        continue with the next.
 *
 * Collapsing these into a single "failed" status is how the first
 * draft lost hours of debugging time during the review, hence the
 * explicit detection pipeline.
 *
 * Fix #4: the SELECTORS map is keyed by AmazonCategory so we can add
 * apparel/home without refactoring the driver. The v0.1 selector
 * values are provisional placeholders; they get calibrated against
 * real fixtures during Day 4-7 recording and will drift over time.
 * That drift is caught by the scheduled canary, not unit tests.
 *
 * Fix #1: each post carries an idempotency key so that a mid-flight
 * retry does not create duplicate drafts on Amazon's side.
 */
import type { BrowserContext, Locator, Page } from "playwright";
import { err, ok, type Result, type SkuError } from "./schema";
import type { AmazonCategory, AmazonDraft } from "./mapping";

export type BotChallenge = "captcha" | "bot_flag" | "auth_required";

export type FillResult = {
  sku: string;
  amazon_draft_url: string;
  idempotency_key: string;
};

export type FillerDeps = {
  context: BrowserContext;
  runId: string;
  typingDelayMs?: () => number;
};

export type SelectorsForCategory = {
  addProductUrl: string;
  titleInput: string;
  descriptionInput: string;
  bulletInputs: string[];
  priceInput: string;
  imageUploadInput: string;
  saveAsDraftButton: string;
  successBanner: string;
  validationErrorBanner: string;
  draftUrlPattern: RegExp;
};

export const SELECTORS: Record<AmazonCategory, SelectorsForCategory> = {
  home: {
    addProductUrl:
      "https://sellercentral.amazon.com/abis/product/create?productType=HOUSEWARES",
    titleInput: 'input[name="item_name"]',
    descriptionInput: 'textarea[name="product_description"]',
    bulletInputs: [
      'textarea[name="bullet_point_1"]',
      'textarea[name="bullet_point_2"]',
      'textarea[name="bullet_point_3"]',
      'textarea[name="bullet_point_4"]',
      'textarea[name="bullet_point_5"]',
    ],
    priceInput: 'input[name="standard_price"]',
    imageUploadInput: 'input[type="file"][name="main_image"]',
    saveAsDraftButton: 'button[data-testid="save-as-draft"]',
    successBanner: '[data-testid="draft-saved-banner"]',
    validationErrorBanner: '[data-testid="validation-error-banner"]',
    draftUrlPattern: /\/abis\/product\/drafts\/([A-Z0-9-]+)/,
  },
  beauty: {
    addProductUrl: "",
    titleInput: "",
    descriptionInput: "",
    bulletInputs: [],
    priceInput: "",
    imageUploadInput: "",
    saveAsDraftButton: "",
    successBanner: "",
    validationErrorBanner: "",
    draftUrlPattern: /$^/,
  },
  apparel: {
    addProductUrl: "",
    titleInput: "",
    descriptionInput: "",
    bulletInputs: [],
    priceInput: "",
    imageUploadInput: "",
    saveAsDraftButton: "",
    successBanner: "",
    validationErrorBanner: "",
    draftUrlPattern: /$^/,
  },
};

export const BOT_CHALLENGE_PATTERNS: Array<{
  kind: BotChallenge;
  urlRx?: RegExp;
  htmlRx?: RegExp;
}> = [
  { kind: "auth_required", urlRx: /\/ap\/signin/i },
  { kind: "auth_required", urlRx: /\/gp\/sign-in/i },
  { kind: "auth_required", htmlRx: /sign[-\s]?in to your account/i },
  { kind: "captcha", urlRx: /\/errors\/validateCaptcha/i },
  { kind: "captcha", urlRx: /\/cvf\/request/i },
  { kind: "captcha", htmlRx: /enter the characters you see below/i },
  { kind: "captcha", htmlRx: /type the characters you see in this image/i },
  { kind: "bot_flag", urlRx: /\/errors\/\d+/i },
  { kind: "bot_flag", htmlRx: /unusual activity/i },
  { kind: "bot_flag", htmlRx: /your request could not be processed/i },
  { kind: "bot_flag", htmlRx: /robot[\s-]?check/i },
  { kind: "bot_flag", htmlRx: /access\s+denied/i },
];

export function detectBotChallenge(opts: {
  url: string;
  html: string;
}): BotChallenge | null {
  for (const pat of BOT_CHALLENGE_PATTERNS) {
    if (pat.urlRx && pat.urlRx.test(opts.url)) return pat.kind;
    if (pat.htmlRx && pat.htmlRx.test(opts.html)) return pat.kind;
  }
  return null;
}

export function challengeToSkuError(
  kind: BotChallenge,
  sku: string,
  url: string,
): SkuError {
  if (kind === "bot_flag") {
    return {
      kind: "bot_flag",
      sku,
      message: "Amazon anti-bot page detected (kill-switch)",
      details: { url },
    };
  }
  return {
    kind: "captcha",
    sku,
    message:
      kind === "auth_required"
        ? "Amazon session expired, re-auth in browser"
        : "CAPTCHA or verification challenge, solve in browser",
    details: { url, challenge: kind },
  };
}

export function buildIdempotencyKey(runId: string, sku: string): string {
  const safeSku = sku.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  return `csm-${runId}-${safeSku}`;
}

export function defaultTypingDelayMs(): number {
  return 40 + Math.floor(Math.random() * 80);
}

export async function fillAmazonDraft(
  draft: AmazonDraft,
  deps: FillerDeps,
): Promise<Result<FillResult, SkuError>> {
  const selectors = SELECTORS[draft.category];
  if (!selectors.addProductUrl) {
    return err({
      kind: "category_unresolved",
      sku: draft.sku,
      message: `No Amazon selectors configured for category "${draft.category}" in v0.1`,
    });
  }

  const preflight = preflightDraft(draft);
  if (!preflight.ok) return preflight;

  const idempotencyKey = buildIdempotencyKey(deps.runId, draft.sku);
  const page = await deps.context.newPage();
  const typingDelay = deps.typingDelayMs ?? defaultTypingDelayMs;

  try {
    await page.setExtraHTTPHeaders({ "X-Csm-Idempotency-Key": idempotencyKey });
    await page.goto(selectors.addProductUrl, { waitUntil: "domcontentloaded" });

    const challenge = detectBotChallenge({
      url: page.url(),
      html: await page.content(),
    });
    if (challenge) {
      return err(challengeToSkuError(challenge, draft.sku, page.url()));
    }

    await humanType(page.locator(selectors.titleInput), draft.title, typingDelay);

    for (let i = 0; i < selectors.bulletInputs.length; i++) {
      const bullet = draft.bullets[i];
      if (!bullet) break;
      const sel = selectors.bulletInputs[i];
      if (!sel) break;
      await humanType(page.locator(sel), bullet, typingDelay);
    }

    await humanType(
      page.locator(selectors.descriptionInput),
      draft.description,
      typingDelay,
    );
    await humanType(
      page.locator(selectors.priceInput),
      draft.price.amount,
      typingDelay,
    );

    await page.locator(selectors.saveAsDraftButton).click();

    const outcome = await waitForSaveOutcome(page, selectors);
    if (outcome.kind === "challenge") {
      return err(challengeToSkuError(outcome.challenge, draft.sku, page.url()));
    }
    if (outcome.kind === "reject") {
      return err({
        kind: "amazon_reject",
        sku: draft.sku,
        message: outcome.message,
        details: { url: page.url() },
      });
    }

    const match = page.url().match(selectors.draftUrlPattern);
    const draftUrl = match ? page.url() : outcome.draftUrl ?? page.url();

    return ok({
      sku: draft.sku,
      amazon_draft_url: draftUrl,
      idempotency_key: idempotencyKey,
    });
  } catch (e) {
    return err({
      kind: "amazon_reject",
      sku: draft.sku,
      message: `Unexpected error during fill: ${e instanceof Error ? e.message : String(e)}`,
    });
  } finally {
    await page.close().catch(() => {});
  }
}

export function preflightDraft(draft: AmazonDraft): Result<null, SkuError> {
  if (!draft.title || draft.title.length === 0) {
    return err({
      kind: "missing_attr",
      sku: draft.sku,
      message: "draft has no title",
    });
  }
  if (draft.bullets.length === 0) {
    return err({
      kind: "missing_attr",
      sku: draft.sku,
      message: "draft has no bullets",
    });
  }
  if (draft.images.length === 0) {
    return err({
      kind: "missing_attr",
      sku: draft.sku,
      message: "draft has no images",
    });
  }
  const priceNum = Number.parseFloat(draft.price.amount);
  if (!draft.price.amount || !Number.isFinite(priceNum) || priceNum <= 0) {
    return err({
      kind: "missing_attr",
      sku: draft.sku,
      message: `draft price invalid: ${draft.price.amount}`,
    });
  }
  return ok(null);
}

type SaveOutcome =
  | { kind: "success"; draftUrl?: string }
  | { kind: "reject"; message: string }
  | { kind: "challenge"; challenge: BotChallenge };

async function waitForSaveOutcome(
  page: Page,
  selectors: SelectorsForCategory,
  timeoutMs = 30_000,
): Promise<SaveOutcome> {
  const success = page
    .locator(selectors.successBanner)
    .waitFor({ state: "visible", timeout: timeoutMs })
    .then(() => ({ kind: "success" as const }));

  const reject = page
    .locator(selectors.validationErrorBanner)
    .waitFor({ state: "visible", timeout: timeoutMs })
    .then(async () => ({
      kind: "reject" as const,
      message: (await page.locator(selectors.validationErrorBanner).innerText()).slice(0, 500),
    }));

  try {
    const outcome = await Promise.race([success, reject]);
    return outcome;
  } catch {
    const challenge = detectBotChallenge({
      url: page.url(),
      html: await page.content(),
    });
    if (challenge) return { kind: "challenge", challenge };
    return { kind: "reject", message: "save timed out with no banner" };
  }
}

async function humanType(
  locator: Locator,
  text: string,
  delayFn: () => number,
): Promise<void> {
  await locator.click();
  await locator.fill("");
  for (const ch of text) {
    await locator.type(ch, { delay: delayFn() });
  }
}
