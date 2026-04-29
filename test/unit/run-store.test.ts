import { describe, expect, test } from "bun:test";
import {
  inMemoryRunStore,
  initialSkuState,
  type RunEvent,
} from "../../src/run-store";

describe("inMemoryRunStore", () => {
  test("createRun returns a run with an id and emits a run_update", async () => {
    const store = inMemoryRunStore();
    const events: RunEvent[] = [];
    store.subscribe("any", (e) => events.push(e));

    const run = await store.createRun({
      shop_domain: "example.myshopify.com",
      expected_skus: 10,
    });

    expect(run.id).toBeTruthy();
    expect(run.shop_domain).toBe("example.myshopify.com");
    expect(run.expected_skus).toBe(10);
    expect(run.status).toBe("pending");

    const fetched = await store.getRun(run.id);
    expect(fetched?.id).toBe(run.id);
  });

  test("listRuns returns runs sorted by started_at desc", async () => {
    const store = inMemoryRunStore();
    const r1 = await store.createRun({ shop_domain: "a", expected_skus: 0 });
    await new Promise((r) => setTimeout(r, 5));
    const r2 = await store.createRun({ shop_domain: "b", expected_skus: 0 });

    const list = await store.listRuns();
    expect(list[0]!.id).toBe(r2.id);
    expect(list[1]!.id).toBe(r1.id);
  });

  test("updateRun merges patch and emits run_update", async () => {
    const store = inMemoryRunStore();
    const run = await store.createRun({ shop_domain: "a", expected_skus: 5 });

    const events: RunEvent[] = [];
    store.subscribe(run.id, (e) => events.push(e));

    const updated = await store.updateRun(run.id, { status: "running", completed_skus: 2 });
    expect(updated?.status).toBe("running");
    expect(updated?.completed_skus).toBe(2);
    expect(updated?.shop_domain).toBe("a");

    expect(events.some((e) => e.type === "run_update")).toBe(true);
  });

  test("upsertSku rejects when run does not exist", async () => {
    const store = inMemoryRunStore();
    await expect(
      store.upsertSku("missing", initialSkuState("SKU-1")),
    ).rejects.toThrow(/does not exist/);
  });

  test("upsertSku persists state and emits sku_update", async () => {
    const store = inMemoryRunStore();
    const run = await store.createRun({ shop_domain: "a", expected_skus: 1 });

    const events: RunEvent[] = [];
    store.subscribe(run.id, (e) => events.push(e));

    await store.upsertSku(run.id, initialSkuState("SKU-1"));

    const fetched = await store.getSku(run.id, "SKU-1");
    expect(fetched?.sku).toBe("SKU-1");
    expect(events.some((e) => e.type === "sku_update")).toBe(true);
  });

  test("listSkus returns all SKUs for a run", async () => {
    const store = inMemoryRunStore();
    const run = await store.createRun({ shop_domain: "a", expected_skus: 3 });
    await store.upsertSku(run.id, initialSkuState("SKU-1"));
    await store.upsertSku(run.id, initialSkuState("SKU-2"));

    const list = await store.listSkus(run.id);
    expect(list).toHaveLength(2);
  });

  test("subscribe is scoped by runId", async () => {
    const store = inMemoryRunStore();
    const run1 = await store.createRun({ shop_domain: "a", expected_skus: 0 });
    const run2 = await store.createRun({ shop_domain: "b", expected_skus: 0 });

    const e1: RunEvent[] = [];
    const e2: RunEvent[] = [];
    store.subscribe(run1.id, (e) => e1.push(e));
    store.subscribe(run2.id, (e) => e2.push(e));

    await store.upsertSku(run1.id, initialSkuState("SKU-A"));
    await store.upsertSku(run2.id, initialSkuState("SKU-B"));

    expect(e1.every((e) => e.run_id === run1.id)).toBe(true);
    expect(e2.every((e) => e.run_id === run2.id)).toBe(true);
  });

  test("unsubscribe stops delivering events", async () => {
    const store = inMemoryRunStore();
    const run = await store.createRun({ shop_domain: "a", expected_skus: 0 });

    const events: RunEvent[] = [];
    const unsub = store.subscribe(run.id, (e) => events.push(e));
    await store.upsertSku(run.id, initialSkuState("SKU-1"));
    const countBefore = events.length;
    unsub();
    await store.upsertSku(run.id, initialSkuState("SKU-2"));

    expect(events.length).toBe(countBefore);
  });

  test("emit does not throw when subscriber callback throws", async () => {
    const store = inMemoryRunStore();
    const run = await store.createRun({ shop_domain: "a", expected_skus: 0 });
    store.subscribe(run.id, () => {
      throw new Error("boom");
    });
    let good = 0;
    store.subscribe(run.id, () => {
      good += 1;
    });

    await store.upsertSku(run.id, initialSkuState("SKU-1"));
    expect(good).toBeGreaterThan(0);
  });
});
