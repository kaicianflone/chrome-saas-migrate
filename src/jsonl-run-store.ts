/**
 * jsonl-run-store.ts — crash-safe RunStore backed by per-run JSONL files.
 *
 * Layout: ~/.csm/runs/{runId}.jsonl, one event per line. Each mutation
 * appends a single line; reads come from an in-memory cache that is
 * populated on construction by replaying every file in the directory.
 *
 * Event format:
 *   { "kind": "run", "run": Run }       — full Run snapshot
 *   { "kind": "sku", "state": SkuState } — full SkuState snapshot
 *
 * Last-write-wins semantics, so callers don't reason about diffs and
 * partial writes can't corrupt earlier state. Cost is O(events) per
 * run on startup; for thousands of SKUs that's milliseconds.
 *
 * Crash safety: append is sync (fs.appendFileSync). A torn final line
 * from a power loss is ignored on replay. We do NOT call fsync — a
 * power loss within tens of milliseconds of a write may lose the
 * latest event. Acceptable for v0.1 since the next run reconciles by
 * re-extracting from Shopify and skipping terminal SKUs.
 *
 * Concurrency: one writer per runId. The CLI enforces this by owning
 * the run for its lifetime; `csm server` is read-mostly (it can mark
 * approve/skip but those routes are intended to be paired with a
 * concurrently-running `csm run` or used standalone after a crash).
 * If two processes write the same file at the same time you'll get
 * interleaved JSON and replay will skip the bad lines.
 */
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from "fs";
import { homedir } from "os";
import { join } from "path";
import type {
  Run,
  RunEvent,
  RunStore,
  SkuState,
  Unsubscribe,
} from "./run-store";

export type JsonlEvent =
  | { kind: "run"; run: Run }
  | { kind: "sku"; state: SkuState };

export type JsonlStoreOpts = {
  baseDir?: string;
  idGen?: () => string;
};

export function defaultRunsDir(): string {
  return join(homedir(), ".csm", "runs");
}

export async function jsonlRunStore(
  opts: JsonlStoreOpts = {},
): Promise<RunStore> {
  const baseDir = opts.baseDir ?? defaultRunsDir();
  mkdirSync(baseDir, { recursive: true });
  const idGen = opts.idGen ?? defaultIdGen;

  const runs = new Map<string, Run>();
  const skus = new Map<string, Map<string, SkuState>>();
  const subscribers = new Map<string, Set<(e: RunEvent) => void>>();

  replay(baseDir, runs, skus);

  function pathFor(runId: string): string {
    return join(baseDir, `${runId}.jsonl`);
  }

  function append(runId: string, event: JsonlEvent): void {
    appendFileSync(pathFor(runId), `${JSON.stringify(event)}\n`);
  }

  function skusFor(runId: string): Map<string, SkuState> {
    let m = skus.get(runId);
    if (!m) {
      m = new Map();
      skus.set(runId, m);
    }
    return m;
  }

  function emit(event: RunEvent): void {
    const set = subscribers.get(event.run_id);
    if (!set) return;
    for (const cb of set) {
      try {
        cb(event);
      } catch {
        // A broken subscriber must not kill the emit loop.
      }
    }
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
      append(run.id, { kind: "run", run });
      emit({ type: "run_update", run_id: run.id, run });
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
      append(id, { kind: "run", run: merged });
      emit({ type: "run_update", run_id: id, run: merged });
      return merged;
    },

    async upsertSku(runId, state) {
      if (!runs.has(runId)) {
        throw new Error(`upsertSku: run ${runId} does not exist`);
      }
      skusFor(runId).set(state.sku, state);
      append(runId, { kind: "sku", state });
      emit({ type: "sku_update", run_id: runId, sku: state.sku, state });
    },

    async getSku(runId, sku) {
      return skusFor(runId).get(sku) ?? null;
    },

    async listSkus(runId) {
      return [...skusFor(runId).values()];
    },

    subscribe(runId, cb): Unsubscribe {
      let set = subscribers.get(runId);
      if (!set) {
        set = new Set();
        subscribers.set(runId, set);
      }
      set.add(cb);
      return () => set!.delete(cb);
    },

    emit,
  };
}

function replay(
  baseDir: string,
  runs: Map<string, Run>,
  skus: Map<string, Map<string, SkuState>>,
): void {
  let entries: string[];
  try {
    entries = readdirSync(baseDir);
  } catch {
    return;
  }

  for (const file of entries) {
    if (!file.endsWith(".jsonl")) continue;
    const path = join(baseDir, file);
    try {
      if (!statSync(path).isFile()) continue;
    } catch {
      continue;
    }

    const runId = file.replace(/\.jsonl$/, "");
    const content = readFileSync(path, "utf8");
    const skuMap = new Map<string, SkuState>();

    for (const line of content.split("\n")) {
      if (!line) continue;
      let event: JsonlEvent;
      try {
        event = JSON.parse(line) as JsonlEvent;
      } catch {
        // Tolerate a torn final line from a crashed write.
        continue;
      }
      if (event.kind === "run") {
        runs.set(event.run.id, event.run);
      } else if (event.kind === "sku") {
        skuMap.set(event.state.sku, event.state);
      }
    }

    if (skuMap.size > 0) skus.set(runId, skuMap);
  }
}

function defaultIdGen(): string {
  return `run_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}
