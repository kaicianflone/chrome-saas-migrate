import { describe, expect, test } from "bun:test";
import { createHandler } from "../../src/server";
import { inMemoryRunStore, initialSkuState } from "../../src/run-store";

function setup() {
  const store = inMemoryRunStore();
  const handler = createHandler({ store });
  return { store, handler };
}

async function call(
  handler: (req: Request) => Promise<Response>,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { "Content-Type": "application/json" };
  }
  const resp = await handler(new Request(`http://localhost${path}`, init));
  const text = await resp.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // html response for GET /
  }
  return { status: resp.status, body: parsed };
}

describe("server: GET /", () => {
  test("returns HTML shell", async () => {
    const { handler } = setup();
    const resp = await handler(new Request("http://localhost/"));
    expect(resp.status).toBe(200);
    expect(resp.headers.get("Content-Type")).toContain("text/html");
    const body = await resp.text();
    expect(body).toContain("chrome-saas-migrate");
  });
});

describe("server: runs lifecycle", () => {
  test("POST /api/runs with bad body returns 400", async () => {
    const { handler } = setup();
    const r = await call(handler, "POST", "/api/runs", { not_shop: "x" });
    expect(r.status).toBe(400);
  });

  test("POST /api/runs creates a run and returns 201", async () => {
    const { handler } = setup();
    const r = await call(handler, "POST", "/api/runs", {
      shop_domain: "example.myshopify.com",
      expected_skus: 5,
    });
    expect(r.status).toBe(201);
    const body = r.body as { id: string; shop_domain: string; expected_skus: number };
    expect(body.id).toBeTruthy();
    expect(body.shop_domain).toBe("example.myshopify.com");
    expect(body.expected_skus).toBe(5);
  });

  test("GET /api/runs lists created runs", async () => {
    const { handler } = setup();
    await call(handler, "POST", "/api/runs", { shop_domain: "a", expected_skus: 0 });
    await call(handler, "POST", "/api/runs", { shop_domain: "b", expected_skus: 0 });
    const r = await call(handler, "GET", "/api/runs");
    expect(r.status).toBe(200);
    expect((r.body as unknown[]).length).toBe(2);
  });

  test("GET /api/runs/:id returns run with empty skus", async () => {
    const { handler } = setup();
    const create = await call(handler, "POST", "/api/runs", {
      shop_domain: "a",
      expected_skus: 0,
    });
    const id = (create.body as { id: string }).id;
    const r = await call(handler, "GET", `/api/runs/${id}`);
    expect(r.status).toBe(200);
    const body = r.body as { run: unknown; skus: unknown[] };
    expect(body.run).toBeTruthy();
    expect(body.skus).toEqual([]);
  });

  test("GET /api/runs/missing returns 404", async () => {
    const { handler } = setup();
    const r = await call(handler, "GET", "/api/runs/missing");
    expect(r.status).toBe(404);
  });
});

describe("server: sku endpoints", () => {
  test("GET /api/runs/:id/skus/:sku returns full SkuState", async () => {
    const { store, handler } = setup();
    const run = await store.createRun({ shop_domain: "a", expected_skus: 1 });
    await store.upsertSku(run.id, initialSkuState("SKU-1"));

    const r = await call(handler, "GET", `/api/runs/${run.id}/skus/SKU-1`);
    expect(r.status).toBe(200);
    expect((r.body as { sku: string }).sku).toBe("SKU-1");
  });

  test("GET missing SKU returns 404", async () => {
    const { store, handler } = setup();
    const run = await store.createRun({ shop_domain: "a", expected_skus: 0 });
    const r = await call(handler, "GET", `/api/runs/${run.id}/skus/nope`);
    expect(r.status).toBe(404);
  });

  test("POST approve transitions status and updates store", async () => {
    const { store, handler } = setup();
    const run = await store.createRun({ shop_domain: "a", expected_skus: 1 });
    await store.upsertSku(run.id, initialSkuState("SKU-1"));

    const r = await call(handler, "POST", `/api/runs/${run.id}/skus/SKU-1/approve`);
    expect(r.status).toBe(200);
    expect((r.body as { status: string }).status).toBe("approved");

    const stored = await store.getSku(run.id, "SKU-1");
    expect(stored?.status).toBe("approved");
  });

  test("POST skip transitions status", async () => {
    const { store, handler } = setup();
    const run = await store.createRun({ shop_domain: "a", expected_skus: 1 });
    await store.upsertSku(run.id, initialSkuState("SKU-1"));

    const r = await call(handler, "POST", `/api/runs/${run.id}/skus/SKU-1/skip`);
    expect(r.status).toBe(200);
    expect((r.body as { status: string }).status).toBe("skipped");
  });

  test("POST approve on missing SKU returns 404", async () => {
    const { store, handler } = setup();
    const run = await store.createRun({ shop_domain: "a", expected_skus: 0 });
    const r = await call(handler, "POST", `/api/runs/${run.id}/skus/nope/approve`);
    expect(r.status).toBe(404);
  });

  test("URL-encoded SKU segments are decoded", async () => {
    const { store, handler } = setup();
    const run = await store.createRun({ shop_domain: "a", expected_skus: 1 });
    await store.upsertSku(run.id, initialSkuState("SKU/WITH/SLASHES"));

    const encoded = encodeURIComponent("SKU/WITH/SLASHES");
    const r = await call(handler, "GET", `/api/runs/${run.id}/skus/${encoded}`);
    expect(r.status).toBe(200);
    expect((r.body as { sku: string }).sku).toBe("SKU/WITH/SLASHES");
  });
});

describe("server: SSE endpoint", () => {
  test("returns 200 with text/event-stream for existing run", async () => {
    const { store, handler } = setup();
    const run = await store.createRun({ shop_domain: "a", expected_skus: 0 });

    const controller = new AbortController();
    const respPromise = handler(
      new Request(`http://localhost/api/runs/${run.id}/events`, {
        signal: controller.signal,
      }),
    );
    const resp = await respPromise;
    expect(resp.status).toBe(200);
    expect(resp.headers.get("Content-Type")).toBe("text/event-stream");
    controller.abort();
    try {
      await resp.body?.cancel();
    } catch {
      /* aborted */
    }
  });

  test("returns 404 for missing run", async () => {
    const { handler } = setup();
    const r = await call(handler, "GET", "/api/runs/missing/events");
    expect(r.status).toBe(404);
  });
});

describe("server: unknown routes", () => {
  test("GET unknown path returns 404", async () => {
    const { handler } = setup();
    const r = await call(handler, "GET", "/nope");
    expect(r.status).toBe(404);
  });

  test("POST unknown path returns 404", async () => {
    const { handler } = setup();
    const r = await call(handler, "POST", "/nope");
    expect(r.status).toBe(404);
  });
});
