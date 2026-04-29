/**
 * browser.ts — Chromium bootstrap.
 *
 * Two persistent contexts under ~/.csm/browser/:
 *   - shopify/: merchant's Shopify Admin session
 *   - amazon/:  merchant's Seller Central session
 *
 * They live in separate user-data-dirs so third-party cookies, storage,
 * and fingerprints stay isolated per site. First run opens headful
 * windows for the user to log in; subsequent runs reuse the saved
 * sessions. Sessions expire (Shopify ~weeks, Amazon ~days) so re-auth
 * is expected from time to time. The pipeline detects that via the
 * extract 401/403 → captcha and fill-amazon auth_required paths.
 *
 * We do NOT use launchPersistentContext with a single Chromium and two
 * contexts, because only the default context of a persistent launch
 * actually persists storage. Two persistent launches is the reliable
 * way to get two durable, isolated sessions.
 */
import { mkdirSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { chromium, type BrowserContext } from "playwright";

export type BrowserHandles = {
  shopify: BrowserContext;
  amazon: BrowserContext;
  close(): Promise<void>;
};

export type BrowserOpts = {
  headless?: boolean;
  baseDir?: string;
};

const DEFAULT_VIEWPORT = { width: 1280, height: 900 };

export function defaultBrowserDir(): string {
  return join(homedir(), ".csm", "browser");
}

export async function launchBrowsers(
  opts: BrowserOpts = {},
): Promise<BrowserHandles> {
  const baseDir = opts.baseDir ?? defaultBrowserDir();
  const shopifyDir = join(baseDir, "shopify");
  const amazonDir = join(baseDir, "amazon");
  mkdirSync(shopifyDir, { recursive: true });
  mkdirSync(amazonDir, { recursive: true });

  const headless = opts.headless ?? false;
  const [shopify, amazon] = await Promise.all([
    chromium.launchPersistentContext(shopifyDir, {
      headless,
      viewport: DEFAULT_VIEWPORT,
    }),
    chromium.launchPersistentContext(amazonDir, {
      headless,
      viewport: DEFAULT_VIEWPORT,
    }),
  ]);

  return {
    shopify,
    amazon,
    async close() {
      await Promise.allSettled([shopify.close(), amazon.close()]);
    },
  };
}
