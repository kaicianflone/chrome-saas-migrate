/**
 * server.ts — localhost:7777 review UI for migration runs.
 *
 * Single-user, localhost-only. No auth. If you bind this to a non-
 * loopback interface you are doing it wrong and there is no password
 * between a visitor and your Shopify + Amazon sessions.
 *
 * The handler is exported so tests can drive it with plain Requests
 * (no socket). start() is the thin wrapper that calls Bun.serve().
 */
import {
  initialSkuState,
  type Run,
  type RunEvent,
  type RunStore,
  type SkuState,
  type SkuStatus,
} from "./run-store";

export type ServerDeps = {
  store: RunStore;
};

const DEFAULT_PORT = 7777;

export function createHandler(
  deps: ServerDeps,
): (req: Request) => Promise<Response> {
  return async (req: Request) => {
    const url = new URL(req.url);
    const path = url.pathname;

    try {
      if (path === "/" && req.method === "GET") return html(INDEX_HTML);

      if (path === "/api/runs" && req.method === "GET") {
        return json(await deps.store.listRuns());
      }

      if (path === "/api/runs" && req.method === "POST") {
        const body = await safeJson(req);
        if (!body || typeof body.shop_domain !== "string") {
          return json({ error: "shop_domain is required" }, 400);
        }
        const expected = Number.isFinite(body.expected_skus)
          ? Number(body.expected_skus)
          : 0;
        const run = await deps.store.createRun({
          shop_domain: body.shop_domain,
          expected_skus: expected,
        });
        return json(run, 201);
      }

      const runMatch = path.match(/^\/api\/runs\/([^/]+)$/);
      if (runMatch && req.method === "GET") {
        const runId = decodeURIComponent(runMatch[1]!);
        const run = await deps.store.getRun(runId);
        if (!run) return json({ error: "not found" }, 404);
        const skuList = await deps.store.listSkus(runId);
        return json({ run, skus: skuList.map(summarizeSku) });
      }

      const skuMatch = path.match(/^\/api\/runs\/([^/]+)\/skus\/([^/]+)$/);
      if (skuMatch && req.method === "GET") {
        const runId = decodeURIComponent(skuMatch[1]!);
        const sku = decodeURIComponent(skuMatch[2]!);
        const state = await deps.store.getSku(runId, sku);
        if (!state) return json({ error: "not found" }, 404);
        return json(state);
      }

      const approveMatch = path.match(
        /^\/api\/runs\/([^/]+)\/skus\/([^/]+)\/approve$/,
      );
      if (approveMatch && req.method === "POST") {
        return await transitionSku(deps, approveMatch, "approved");
      }

      const skipMatch = path.match(
        /^\/api\/runs\/([^/]+)\/skus\/([^/]+)\/skip$/,
      );
      if (skipMatch && req.method === "POST") {
        return await transitionSku(deps, skipMatch, "skipped");
      }

      const eventsMatch = path.match(/^\/api\/runs\/([^/]+)\/events$/);
      if (eventsMatch && req.method === "GET") {
        const runId = decodeURIComponent(eventsMatch[1]!);
        const run = await deps.store.getRun(runId);
        if (!run) return json({ error: "not found" }, 404);
        return sseResponse(deps.store, runId, req.signal);
      }

      return json({ error: "not found" }, 404);
    } catch (e) {
      return json(
        { error: e instanceof Error ? e.message : String(e) },
        500,
      );
    }
  };
}

async function transitionSku(
  deps: ServerDeps,
  match: RegExpMatchArray,
  nextStatus: SkuStatus,
): Promise<Response> {
  const runId = decodeURIComponent(match[1]!);
  const sku = decodeURIComponent(match[2]!);
  const state = await deps.store.getSku(runId, sku);
  if (!state) return json({ error: "not found" }, 404);
  const updated: SkuState = {
    ...state,
    status: nextStatus,
    updated_at: new Date().toISOString(),
  };
  await deps.store.upsertSku(runId, updated);
  return json(updated);
}

function summarizeSku(s: SkuState): Pick<SkuState, "sku" | "status" | "updated_at"> {
  return { sku: s.sku, status: s.status, updated_at: s.updated_at };
}

async function safeJson(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const b = await req.json();
    return typeof b === "object" && b !== null ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

function sseResponse(
  store: RunStore,
  runId: string,
  signal: AbortSignal,
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      const send = (event: RunEvent) => {
        controller.enqueue(
          encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`),
        );
      };
      const unsubscribe = store.subscribe(runId, send);
      const heartbeat = setInterval(() => {
        controller.enqueue(encoder.encode(`: heartbeat\n\n`));
      }, 15_000);

      const close = () => {
        clearInterval(heartbeat);
        unsubscribe();
        try {
          controller.close();
        } catch {
          // already closed
        }
      };

      signal.addEventListener("abort", close, { once: true });
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}

export function start(
  deps: ServerDeps,
  opts: { port?: number } = {},
): ReturnType<typeof Bun.serve> {
  const handler = createHandler(deps);
  return Bun.serve({
    port: opts.port ?? DEFAULT_PORT,
    hostname: "127.0.0.1",
    fetch: handler,
  });
}

export function runListForUi(runs: Run[]): Array<Pick<Run, "id" | "shop_domain" | "status" | "expected_skus" | "completed_skus">> {
  return runs.map((r) => ({
    id: r.id,
    shop_domain: r.shop_domain,
    status: r.status,
    expected_skus: r.expected_skus,
    completed_skus: r.completed_skus,
  }));
}

const INDEX_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>chrome-saas-migrate</title>
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <style>
    :root { color-scheme: light dark; }
    body { font: 14px/1.5 system-ui, sans-serif; margin: 0; }
    header { padding: 16px 24px; border-bottom: 1px solid #ddd; }
    header h1 { margin: 0; font-size: 18px; }
    header .sub { color: #666; font-size: 12px; margin-top: 4px; }
    main { display: grid; grid-template-columns: 260px 1fr 1fr; height: calc(100vh - 58px); }
    aside { border-right: 1px solid #ddd; overflow-y: auto; }
    aside .sku { padding: 10px 16px; border-bottom: 1px solid #eee; cursor: pointer; }
    aside .sku:hover { background: #f6f6f6; }
    aside .sku.active { background: #e8f0fe; }
    aside .sku .status { font-size: 11px; color: #666; text-transform: uppercase; }
    section { padding: 16px 24px; overflow-y: auto; border-right: 1px solid #ddd; }
    section:last-child { border-right: none; }
    section h2 { font-size: 13px; color: #666; margin: 0 0 12px; text-transform: uppercase; letter-spacing: 0.5px; }
    .empty { color: #999; padding: 24px; text-align: center; }
    .actions { position: sticky; bottom: 0; background: #fff; border-top: 1px solid #ddd; padding: 12px; display: flex; gap: 8px; }
    button { padding: 8px 14px; font: inherit; cursor: pointer; }
    .approve { background: #166534; color: white; border: none; border-radius: 4px; }
    .skip { background: #f3f4f6; border: 1px solid #d1d5db; border-radius: 4px; }
    pre { background: #f6f6f6; padding: 8px; border-radius: 4px; overflow-x: auto; font-size: 12px; }
    img { max-width: 120px; margin-right: 4px; vertical-align: top; border: 1px solid #eee; }
  </style>
</head>
<body>
  <header>
    <h1>chrome-saas-migrate</h1>
    <div class="sub">v0.1 alpha - Home &amp; Kitchen category only - localhost review UI</div>
  </header>
  <main>
    <aside id="skus"><div class="empty">No SKUs loaded. Start a run from the CLI.</div></aside>
    <section id="shopify"><h2>Shopify source</h2><div class="empty">Select a SKU to view</div></section>
    <section id="amazon"><h2>Amazon draft</h2><div class="empty">Select a SKU to view</div></section>
  </main>
  <script>
    async function main() {
      const runs = await fetch('/api/runs').then(r => r.json());
      if (!runs.length) return;
      const run = runs[0];
      await loadRun(run.id);
    }

    let currentRunId = null;
    let currentSku = null;

    async function loadRun(runId) {
      currentRunId = runId;
      const r = await fetch('/api/runs/' + encodeURIComponent(runId)).then(r => r.json());
      renderSkuList(r.skus);
      subscribeEvents(runId);
    }

    function renderSkuList(skus) {
      const el = document.getElementById('skus');
      if (!skus.length) {
        el.innerHTML = '<div class="empty">Extracting...</div>';
        return;
      }
      el.innerHTML = skus.map(s => \`
        <div class="sku \${s.sku === currentSku ? 'active' : ''}" data-sku="\${s.sku}">
          <div>\${s.sku}</div>
          <div class="status">\${s.status}</div>
        </div>
      \`).join('');
      el.querySelectorAll('.sku').forEach(node => {
        node.addEventListener('click', () => selectSku(node.dataset.sku));
      });
    }

    async function selectSku(sku) {
      currentSku = sku;
      const state = await fetch(
        '/api/runs/' + encodeURIComponent(currentRunId) + '/skus/' + encodeURIComponent(sku)
      ).then(r => r.json());
      renderShopify(state.shopify_product);
      renderAmazon(state);
    }

    function renderShopify(p) {
      const el = document.getElementById('shopify');
      if (!p) { el.innerHTML = '<h2>Shopify source</h2><div class="empty">Not extracted yet</div>'; return; }
      el.innerHTML = \`
        <h2>Shopify source</h2>
        <div><strong>\${p.title}</strong></div>
        <div style="margin:8px 0">\${(p.images || []).slice(0, 6).map(i => '<img src="' + i.url + '">').join('')}</div>
        <pre>\${escapeHtml(p.description_html || '').slice(0, 2000)}</pre>
        <div>Variants: \${(p.variants || []).length}</div>
        <div>Vendor: \${p.vendor || '(none)'}</div>
      \`;
    }

    function renderAmazon(state) {
      const el = document.getElementById('amazon');
      const d = state.amazon_draft;
      if (!d) {
        el.innerHTML = '<h2>Amazon draft</h2><div class="empty">Not mapped yet. Status: ' + state.status + '</div>';
        return;
      }
      el.innerHTML = \`
        <h2>Amazon draft</h2>
        <div><strong>\${d.title}</strong></div>
        <div style="color:#666;margin-bottom:8px">\${(d.category_path || []).join(' > ')}</div>
        <ul>\${(d.bullets || []).map(b => '<li>' + escapeHtml(b) + '</li>').join('')}</ul>
        <pre>\${escapeHtml(d.description || '')}</pre>
        <div>Price: $\${d.price.amount}</div>
        <div class="actions">
          <button class="approve" onclick="approveSku()">Approve</button>
          <button class="skip" onclick="skipSku()">Skip</button>
        </div>
      \`;
    }

    async function approveSku() { await mutateSku('approve'); }
    async function skipSku() { await mutateSku('skip'); }
    async function mutateSku(action) {
      if (!currentRunId || !currentSku) return;
      await fetch('/api/runs/' + encodeURIComponent(currentRunId) + '/skus/' + encodeURIComponent(currentSku) + '/' + action, { method: 'POST' });
    }

    function subscribeEvents(runId) {
      const es = new EventSource('/api/runs/' + encodeURIComponent(runId) + '/events');
      es.addEventListener('sku_update', async () => {
        const r = await fetch('/api/runs/' + encodeURIComponent(runId)).then(r => r.json());
        renderSkuList(r.skus);
        if (currentSku) selectSku(currentSku);
      });
    }

    function escapeHtml(s) {
      return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }

    main();
  </script>
</body>
</html>`;

export { initialSkuState };
