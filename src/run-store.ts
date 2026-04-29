/**
 * run-store.ts — state for the migration UI.
 *
 * v0.1 is in-memory. Persistence to ~/.csm/runs/{runId}.jsonl lands in a
 * follow-up so crash recovery works across restarts. The interface is
 * async up front so the persistent impl drops in without touching
 * callers.
 */
import type { AmazonDraft } from "./mapping";
import type { NormalizedProduct, SkuError } from "./schema";

export type RunStatus =
  | "pending"
  | "extracting"
  | "running"
  | "paused"
  | "completed"
  | "failed";

export type SkuStatus =
  | "pending"
  | "extracted"
  | "mapped"
  | "ready_for_review"
  | "approved"
  | "posted"
  | "skipped"
  | "failed";

export type Run = {
  id: string;
  shop_domain: string;
  started_at: string;
  status: RunStatus;
  expected_skus: number;
  completed_skus: number;
};

export type SkuState = {
  sku: string;
  status: SkuStatus;
  shopify_product: NormalizedProduct | null;
  amazon_draft: AmazonDraft | null;
  amazon_draft_url: string | null;
  error: SkuError | null;
  updated_at: string;
};

export type RunEvent =
  | { type: "sku_update"; run_id: string; sku: string; state: SkuState }
  | { type: "run_update"; run_id: string; run: Run }
  | {
      type: "log";
      run_id: string;
      level: "info" | "warn" | "error";
      message: string;
      ts: string;
    };

export type Unsubscribe = () => void;

export interface RunStore {
  createRun(opts: { shop_domain: string; expected_skus: number }): Promise<Run>;
  getRun(id: string): Promise<Run | null>;
  listRuns(): Promise<Run[]>;
  updateRun(id: string, patch: Partial<Run>): Promise<Run | null>;

  upsertSku(runId: string, state: SkuState): Promise<void>;
  getSku(runId: string, sku: string): Promise<SkuState | null>;
  listSkus(runId: string): Promise<SkuState[]>;

  subscribe(runId: string, cb: (event: RunEvent) => void): Unsubscribe;
  emit(event: RunEvent): void;
}

export function inMemoryRunStore(opts: { idGen?: () => string } = {}): RunStore {
  const runs = new Map<string, Run>();
  const skus = new Map<string, Map<string, SkuState>>();
  const subscribers = new Map<string, Set<(e: RunEvent) => void>>();
  const idGen = opts.idGen ?? defaultIdGen;

  function skusFor(runId: string): Map<string, SkuState> {
    let m = skus.get(runId);
    if (!m) {
      m = new Map();
      skus.set(runId, m);
    }
    return m;
  }

  return {
    async createRun({ shop_domain, expected_skus }) {
      const run: Run = {
        id: idGen(),
        shop_domain,
        started_at: new Date().toISOString(),
        status: "pending",
        expected_skus,
        completed_skus: 0,
      };
      runs.set(run.id, run);
      this.emit({ type: "run_update", run_id: run.id, run });
      return run;
    },

    async getRun(id) {
      return runs.get(id) ?? null;
    },

    async listRuns() {
      return [...runs.values()].sort((a, b) =>
        b.started_at.localeCompare(a.started_at),
      );
    },

    async updateRun(id, patch) {
      const existing = runs.get(id);
      if (!existing) return null;
      const merged: Run = { ...existing, ...patch };
      runs.set(id, merged);
      this.emit({ type: "run_update", run_id: id, run: merged });
      return merged;
    },

    async upsertSku(runId, state) {
      if (!runs.has(runId)) {
        throw new Error(`upsertSku: run ${runId} does not exist`);
      }
      skusFor(runId).set(state.sku, state);
      this.emit({ type: "sku_update", run_id: runId, sku: state.sku, state });
    },

    async getSku(runId, sku) {
      return skusFor(runId).get(sku) ?? null;
    },

    async listSkus(runId) {
      return [...skusFor(runId).values()];
    },

    subscribe(runId, cb) {
      let set = subscribers.get(runId);
      if (!set) {
        set = new Set();
        subscribers.set(runId, set);
      }
      set.add(cb);
      return () => set!.delete(cb);
    },

    emit(event) {
      const set = subscribers.get(event.run_id);
      if (!set) return;
      for (const cb of set) {
        try {
          cb(event);
        } catch {
          // A broken subscriber must not kill the emit loop.
        }
      }
    },
  };
}

function defaultIdGen(): string {
  return `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export function initialSkuState(sku: string): SkuState {
  return {
    sku,
    status: "pending",
    shopify_product: null,
    amazon_draft: null,
    amazon_draft_url: null,
    error: null,
    updated_at: new Date().toISOString(),
  };
}
