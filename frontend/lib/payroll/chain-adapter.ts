/**
 * Real chain adapter for payroll run execution (issue #779).
 *
 * The lifecycle in `run.ts` is chain-agnostic. This adapter wires it to the
 * real StreamPay contract entry point (`createStreamForDuration`, which uses
 * the same `create_stream` contract call and allowance flow as the single
 * stream form) and reconciles interrupted submissions against the sender's
 * on-chain streams.
 *
 * Idempotency journal
 * -------------------
 * The contract has no idempotency-key parameter, so the adapter keeps a local
 * journal keyed by `lineIdempotencyKey(runId, line)`:
 *
 *  1. Before submitting, write a `pending` entry with the line fingerprint and
 *     creation time to storage (localStorage by default, in-memory fallback).
 *  2. Submit the stream.
 *  3. On success, record `streamId` / `txHash` as `committed`.
 *
 * If the response is lost or the tab crashes after the chain accepted the
 * transaction, the next `lookupByIdempotencyKey` (called by the executor
 * before every submission, and again inside `submitLine`) scans the sender's
 * on-chain streams for an unclaimed stream matching recipient, token, deposit
 * and duration, created at/after the pending entry. It adopts that stream
 * instead of creating a second one. A Web Lock (when available) serialises
 * submissions of the same key across tabs in the same browser.
 */

import {
  createStreamForDuration,
  fetchStreamsFor,
  readTokenAllowance,
  readTokenBalance,
  tokenContractId,
  type TxSigner,
} from "../stellar.ts";
import type { StreamView } from "../stream-types.ts";
import type {
  PayrollChainAdapter,
  PayrollRunLine,
  SubmittedLine,
} from "./run.ts";

export interface IdempotencyJournalEntry {
  idempotencyKey: string;
  runId: string;
  recipient: string;
  asset: string;
  /** Smallest token units, decimal string. */
  amount: string;
  /** Seconds, decimal string. */
  durationSeconds: string;
  createdAt: number;
  streamId?: string;
  txHash?: string;
  committedAt?: number;
}

interface JournalFile {
  version: 1;
  entries: Record<string, IdempotencyJournalEntry>;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

export interface SubmitStreamInput {
  sender: string;
  line: PayrollRunLine;
  token: string;
  cancelable: boolean;
  idempotencyKey: string;
}

export interface PayrollChainAdapterOptions {
  /** Connected wallet address (sender). */
  sender: string;
  /** Connected wallet transaction signer. */
  signer: TxSigner;
  /** Cancelable flag applied to each stream (default true). */
  cancelable?: boolean;
  /** Storage for the idempotency journal; null forces in-memory storage. */
  storage?: StorageLike | null;
  networkLabel?: string;
  now?: () => number;
  /** Test seam: replaces the real contract submission. */
  submitStream?: (input: SubmitStreamInput) => Promise<SubmittedLine>;
  /** Test seam: replaces the sender-stream read used for reconciliation. */
  listSenderStreams?: (sender: string) => Promise<StreamView[]>;
  /** Test seam: replaces the real token balance read. */
  balance?: (asset: string) => Promise<bigint>;
  /** Test seam: replaces the real token allowance read. */
  allowance?: (asset: string) => Promise<bigint>;
}

export function payrollIdempotencyStorageKey(networkLabel: string): string {
  return `streampay:${networkLabel}:payrollRunIdempotency:v1`;
}

function defaultStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function emptyJournal(): JournalFile {
  return { version: 1, entries: {} };
}

function readJournal(storage: StorageLike | null, key: string): JournalFile {
  if (!storage) return emptyJournal();
  try {
    const raw = storage.getItem(key);
    if (!raw) return emptyJournal();
    const parsed = JSON.parse(raw) as JournalFile;
    if (
      !parsed ||
      parsed.version !== 1 ||
      typeof parsed.entries !== "object" ||
      !parsed.entries
    ) {
      return emptyJournal();
    }
    return parsed;
  } catch {
    return emptyJournal();
  }
}

async function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const locks =
    typeof navigator !== "undefined"
      ? (navigator as Navigator & { locks?: LockManager }).locks
      : undefined;
  if (locks && typeof locks.request === "function") {
    return locks.request(`streampay-payroll-submit:${key}`, fn);
  }
  return fn();
}

/**
 * Builds the chain adapter used by the payroll runs page. The returned adapter
 * submits real streams with the connected wallet and reconciles by
 * idempotency journal + on-chain sender streams.
 */
export function createPayrollChainAdapter(
  options: PayrollChainAdapterOptions,
): PayrollChainAdapter {
  const storage =
    options.storage === undefined ? defaultStorage() : options.storage;
  const networkLabel = options.networkLabel ?? "testnet";
  const storageKey = payrollIdempotencyStorageKey(networkLabel);
  const clock = options.now ?? Date.now;
  let memory: JournalFile = emptyJournal();
  let forceMemory = false;
  const inFlight = new Map<string, Promise<SubmittedLine>>();

  const load = (): JournalFile =>
    storage && !forceMemory ? readJournal(storage, storageKey) : memory;
  const persist = (file: JournalFile): void => {
    if (storage && !forceMemory) {
      try {
        storage.setItem(storageKey, JSON.stringify(file));
        return;
      } catch {
        // Storage full/blocked: keep the journal in memory for this session.
        forceMemory = true;
      }
    }
    memory = file;
  };
  const getEntry = (key: string): IdempotencyJournalEntry | undefined =>
    load().entries[key];
  const putEntry = (entry: IdempotencyJournalEntry): void => {
    const file = load();
    persist({
      version: 1,
      entries: { ...file.entries, [entry.idempotencyKey]: entry },
    });
  };

  const listSenderStreams =
    options.listSenderStreams ??
    ((sender: string) => fetchStreamsFor(sender, "sender"));

  const submitStream =
    options.submitStream ??
    (async (input: SubmitStreamInput): Promise<SubmittedLine> => {
      const submitted = await createStreamForDuration(
        input.sender,
        input.line.recipient,
        input.token,
        input.line.amount.toString(),
        input.line.durationSeconds,
        input.cancelable,
        options.signer,
      );
      return {
        streamId: submitted.streamId,
        ...(submitted.txHash ? { txHash: submitted.txHash } : {}),
      };
    });

  const readBalance =
    options.balance ??
    (async (asset: string) =>
      (await readTokenBalance(tokenContractId(asset), options.sender)) ?? 0n);
  const readAllowance =
    options.allowance ??
    (async (asset: string) =>
      (await readTokenAllowance(tokenContractId(asset), options.sender)) ?? 0n);

  /**
   * Reconciles a pending journal entry against the sender's on-chain streams.
   * Streams already committed under another key are excluded so duplicate
   * identical lines cannot adopt each other's stream.
   */
  async function reconcile(
    key: string,
    line?: PayrollRunLine,
  ): Promise<SubmittedLine | null> {
    const file = load();
    const entry = file.entries[key];
    if (!entry) return null;

    const claimedIds = new Set(
      Object.entries(file.entries)
        .filter(([otherKey, other]) => otherKey !== key && other.streamId)
        .map(([, other]) => other.streamId as string),
    );

    const target = {
      recipient: line?.recipient ?? entry.recipient,
      asset: line?.asset ?? entry.asset,
      amount: (line?.amount ?? BigInt(entry.amount)).toString(),
      durationSeconds: (line?.durationSeconds ?? BigInt(entry.durationSeconds)).toString(),
    };
    let token: string;
    try {
      token = tokenContractId(target.asset);
    } catch {
      return null;
    }
    // Allow small clock skew between the journal write and ledger start time.
    const earliestStart = Math.floor(entry.createdAt / 1000) - 120;
    const duration = BigInt(target.durationSeconds);

    const streams = await listSenderStreams(options.sender);
    const matches = streams
      .filter(
        (stream) =>
          !claimedIds.has(stream.id) &&
          stream.recipient === target.recipient &&
          stream.token === token &&
          stream.deposit === target.amount &&
          BigInt(stream.endTime - stream.startTime) === duration &&
          stream.startTime >= earliestStart,
      )
      .sort(
        (a, b) =>
          a.startTime - b.startTime || Number(a.id) - Number(b.id),
      );
    if (matches.length === 0) return null;
    const chosen = matches[0];
    putEntry({
      ...entry,
      streamId: chosen.id,
      committedAt: clock(),
    });
    return { streamId: chosen.id };
  }

  return {
    async lookupByIdempotencyKey(key, line) {
      const entry = getEntry(key);
      if (!entry) return null;
      if (entry.streamId) {
        return {
          streamId: entry.streamId,
          ...(entry.txHash ? { txHash: entry.txHash } : {}),
        };
      }
      return reconcile(key, line);
    },

    async submitLine({ runId, line, idempotencyKey }) {
      const pending = inFlight.get(idempotencyKey);
      if (pending) return pending;
      const work = withKeyLock(idempotencyKey, async () => {
        // Re-check inside the lock: another tab may have just committed it.
        const existing = getEntry(idempotencyKey);
        if (existing?.streamId) {
          return {
            streamId: existing.streamId,
            ...(existing.txHash ? { txHash: existing.txHash } : {}),
          };
        }
        if (existing) {
          const found = await reconcile(idempotencyKey, line);
          if (found) return found;
        }

        const entry: IdempotencyJournalEntry = {
          idempotencyKey,
          runId,
          recipient: line.recipient,
          asset: line.asset,
          amount: line.amount.toString(),
          durationSeconds: line.durationSeconds.toString(),
          createdAt: clock(),
        };
        // Persist pending BEFORE the chain call: a crash after acceptance
        // still leaves enough data to reconcile instead of resubmitting.
        putEntry(entry);
        const submitted = await submitStream({
          sender: options.sender,
          line,
          token: tokenContractId(line.asset),
          cancelable: options.cancelable ?? true,
          idempotencyKey,
        });
        putEntry({
          ...entry,
          streamId: submitted.streamId,
          ...(submitted.txHash ? { txHash: submitted.txHash } : {}),
          committedAt: clock(),
        });
        return submitted;
      }).finally(() => {
        inFlight.delete(idempotencyKey);
      });
      inFlight.set(idempotencyKey, work);
      return work;
    },

    getBalance: readBalance,
    getAllowance: readAllowance,
  };
}
