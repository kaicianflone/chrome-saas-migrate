import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { jsonlRunStore } from "../../src/jsonl-run-store";
import type { SkuState } from "../../src/run-store";

let baseDir: string;
let counter = 0;
const idGen = () => `run-test-${counter++}`;

beforeEach(() => {
  baseDir = mkdtempSync(join(tmpdir(), "csm-jsonl-"));
  counter = 0;
});

afterEach(() => {
  rmSync(baseDir, { recursive: true, force: true });
});

function makeSku(sku: string, status: SkuState["status"] = "pending"): SkuState {
  return {
    sku,
    status,
    shopify_product: null,
    amazon_draft: null,
    amazon_draft_url: null,
    error: null,
    updated_at: "2026-04-28T00:00:00.000Z",
  };
}

describe("jsonlRunStore", () => {
  test("createRun appends to a per-run jsonl file", async () => {
    const store = await jsonlRunStore({ baseDir, idGen });
    const run = await store.createRun({
      shop_domain: "shop.myshopify.com",
      expected_skus: 3,
    });

    const contents = readFileSync(join(baseDir, `${run.id}.jsonl`), "utf8");
    const lines = contents.trim().split("\n");
    expect(lines).toHaveLength(1);
    const event = JSON.parse(lines[0]!);
    expect(event.kind).toBe("run");
    expect(event.run.id).toBe(run.id);
    expect(event.run.shop_domain).toBe("shop.myshopify.com");
  });

  test("upsertSku appends one line per call", async () => {
    const store = await jsonlRunStore({ baseDir, idGen });
    const run = await store.createRun({
      shop_domain: "s",
      expected_skus: 1,
    });

    await store.upsertSku(run.id, makeSku("A", "pending"));
    await store.upsertSku(run.id, makeSku("A", "ready_for_review"));

    const lines = readFileSync(join(baseDir, `${run.id}.jsonl`), "utf8")
      .trim()
      .split("\n");
    expect(lines).toHaveLength(3);
    const last = JSON.parse(lines[2]!);
    expect(last.kind).toBe("sku");
    expect(last.state.status).toBe("ready_for_review");
  });

  test("replays runs and SKUs from disk on construction", async () => {
    const first = await jsonlRunStore({ baseDir, idGen });
    const run = await first.createRun({ shop_domain: "s", expected_skus: 2 });
    await first.upsertSku(run.id, makeSku("A", "ready_for_review"));
    await first.upsertSku(run.id, makeSku("B", "failed"));
    await first.updateRun(run.id, { status: "completed", completed_skus: 1 });

    counter = 99;
    const second = await jsonlRunStore({ baseDir, idGen });
    const reloaded = await second.getRun(run.id);
    expect(reloaded?.status).toBe("completed");
    expect(reloaded?.completed_skus).toBe(1);

    const skus = await second.listSkus(run.id);
    expect(skus.map((s) => s.sku).sort()).toEqual(["A", "B"]);
    expect(skus.find((s) => s.sku === "A")?.status).toBe("ready_for_review");
    expect(skus.find((s) => s.sku === "B")?.status).toBe("failed");
  });

  test("last write wins after replay", async () => {
    const first = await jsonlRunStore({ baseDir, idGen });
    const run = await first.createRun({ shop_domain: "s", expected_skus: 1 });
    await first.upsertSku(run.id, makeSku("A", "pending"));
    await first.upsertSku(run.id, makeSku("A", "ready_for_review"));
    await first.upsertSku(run.id, makeSku("A", "approved"));

    const second = await jsonlRunStore({ baseDir, idGen });
    const state = await second.getSku(run.id, "A");
    expect(state?.status).toBe("approved");
  });

  test("tolerates a torn final line on replay", async () => {
    const first = await jsonlRunStore({ baseDir, idGen });
    const run = await first.createRun({ shop_domain: "s", expected_skus: 1 });
    await first.upsertSku(run.id, makeSku("A", "ready_for_review"));

    appendFileSync(
      join(baseDir, `${run.id}.jsonl`),
      `{"kind":"sku","state":{"sku":"A","status":"appro`,
    );

    const second = await jsonlRunStore({ baseDir, idGen });
    const state = await second.getSku(run.id, "A");
    expect(state?.status).toBe("ready_for_review");
  });

  test("ignores non-jsonl files in baseDir", async () => {
    writeFileSync(join(baseDir, "README.txt"), "not a run");
    writeFileSync(join(baseDir, "garbage.json"), "{}");

    const store = await jsonlRunStore({ baseDir, idGen });
    expect(await store.listRuns()).toEqual([]);
  });

  test("listRuns sorts by started_at desc", async () => {
    const store = await jsonlRunStore({ baseDir, idGen });
    const a = await store.createRun({ shop_domain: "a", expected_skus: 0 });
    await new Promise((r) => setTimeout(r, 5));
    const b = await store.createRun({ shop_domain: "b", expected_skus: 0 });

    const list = await store.listRuns();
    expect(list.map((r) => r.id)).toEqual([b.id, a.id]);
  });

  test("subscribe receives mutation events", async () => {
    const store = await jsonlRunStore({ baseDir, idGen });
    const run = await store.createRun({ shop_domain: "s", expected_skus: 1 });

    const events: string[] = [];
    const unsub = store.subscribe(run.id, (e) => events.push(e.type));

    await store.upsertSku(run.id, makeSku("A"));
    await store.updateRun(run.id, { status: "running" });
    unsub();
    await store.upsertSku(run.id, makeSku("B"));

    expect(events).toEqual(["sku_update", "run_update"]);
  });

  test("upsertSku for unknown run throws", async () => {
    const store = await jsonlRunStore({ baseDir, idGen });
    await expect(store.upsertSku("nope", makeSku("A"))).rejects.toThrow();
  });

  test("updateRun for unknown run returns null", async () => {
    const store = await jsonlRunStore({ baseDir, idGen });
    expect(await store.updateRun("nope", { status: "running" })).toBeNull();
  });
});
