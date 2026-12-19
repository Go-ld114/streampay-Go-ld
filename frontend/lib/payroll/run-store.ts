/**
 * Persistence for payroll runs (issue #779).
 *
 * Default backend is browser localStorage, scoped by network, following the
 * `lib/storage.ts` / `lib/payroll-approval-store.ts` pattern. Chosen so payroll
 * data (addresses, departments, salaries) stays in the operator's browser and
 * no shared server stores it. The `RunStoreBackend` interface keeps the
 * executor storage-agnostic: an indexer-backed implementation gives multiple
 * operators the same runs, at the cost of tenant/payroll data leaving the
 * browser (documented in docs/PAYROLL_RUNS.md).
 *
 * Conflict safety: every write is compare-and-set on `revision`
 * (`saveIfRevision`). Two operators loading the same revision cannot both
 * claim execution: the first write wins, the second gets `false`.
 */

import {
  deserializePayrollRun,
  serializePayrollRun,
  type PayrollRun,
} from "./run.ts";

export interface RunStoreBackend {
  get(runId: string): PayrollRun | null;
  list(): PayrollRun[];
  /**
   * Saves `run` only if the stored revision equals `expectedRevision`
   * (0 when no run with this id exists yet). Returns false on conflict.
   */
  saveIfRevision(run: PayrollRun, expectedRevision: number): boolean;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

interface StoredRunFile {
  version: 1;
  runs: Record<string, Record<string, unknown>>;
}

export function payrollRunStorageKey(networkLabel: string): string {
  return `streampay:${networkLabel}:payrollRuns:v1`;
}

function defaultStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function emptyFile(): StoredRunFile {
  return { version: 1, runs: {} };
}

function readFile(storage: StorageLike | null, key: string): StoredRunFile {
  if (!storage) return emptyFile();
  try {
    const raw = storage.getItem(key);
    if (!raw) return emptyFile();
    const parsed = JSON.parse(raw) as StoredRunFile;
    if (!parsed || parsed.version !== 1 || typeof parsed.runs !== "object" || !parsed.runs) {
      return emptyFile();
    }
    return parsed;
  } catch {
    return emptyFile();
  }
}

/**
 * Local (single-browser) run store with compare-and-set writes. A null
 * storage uses an in-memory map so the same API works in tests/SSR.
 */
export function createLocalPayrollRunStore(
  storage: StorageLike | null = defaultStorage(),
  networkLabel = "testnet",
): RunStoreBackend {
  const key = payrollRunStorageKey(networkLabel);
  let memory: StoredRunFile = emptyFile();
  const load = (): StoredRunFile => (storage ? readFile(storage, key) : memory);
  const persist = (file: StoredRunFile): void => {
    if (storage) {
      storage.setItem(key, JSON.stringify(file));
    } else {
      memory = file;
    }
  };

  const decodeAll = (): Map<string, PayrollRun> => {
    const file = load();
    const out = new Map<string, PayrollRun>();
    for (const [id, raw] of Object.entries(file.runs)) {
      try {
        out.set(id, deserializePayrollRun(raw));
      } catch {
        // Corrupt single run must not hide other runs.
      }
    }
    return out;
  };

  return {
    get(runId) {
      return decodeAll().get(runId) ?? null;
    },
    list() {
      return [...decodeAll().values()].sort((a, b) => b.updatedAt - a.updatedAt);
    },
    saveIfRevision(run, expectedRevision) {
      const file = load();
      const current = file.runs[run.id];
      const storedRevision = current ? Number(current.revision) : 0;
      if (storedRevision !== expectedRevision) return false;
      persist({
        version: 1,
        runs: {
          ...file.runs,
          [run.id]: serializePayrollRun(run),
        },
      });
      return true;
    },
  };
}
