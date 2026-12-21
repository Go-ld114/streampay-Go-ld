import { describe, it } from "vitest";
import { strict as assert } from "node:assert";
import { Keypair } from "@stellar/stellar-sdk";

import { createPayrollChainAdapter } from "./chain-adapter.ts";
import {
  createPayrollRun,
  executePayrollRun,
  lineIdempotencyKey,
  transitionPayrollRun,
  validateAndRecord,
  type NewPayrollLineInput,
} from "./run.ts";
import { createLocalPayrollRunStore } from "./run-store.ts";
import type { StreamView } from "../stream-types.ts";

const ALICE = Keypair.random().publicKey();
const BOB = Keypair.random().publicKey();
const SENDER = Keypair.random().publicKey();
const CREATOR = Keypair.random().publicKey();
const USDC = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const NOW = 1_800_000_000_000;

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function makeRun(lines: NewPayrollLineInput[] = [
  { recipient: ALICE, asset: USDC, ratePerSecond: 2n, durationSeconds: 100n },
  { recipient: BOB, asset: USDC, ratePerSecond: 3n, durationSeconds: 100n },
]) {
  let run = createPayrollRun({
    id: "run-adapter",
    name: "December payroll",
    periodStart: "2026-12-01",
    periodEnd: "2026-12-31",
    creator: CREATOR,
    lines,
    now: NOW,
  });
  const validated = validateAndRecord(run, { allowedAssets: [USDC] }, NOW);
  assert.equal(validated.ok, true);
  if (!validated.ok) throw new Error("unreachable");
  run = validated.value.run;
  const approved = transitionPayrollRun(run, "approved", {
    expectedRevision: run.revision,
    actor: CREATOR,
    now: NOW + 1,
  });
  assert.equal(approved.ok, true);
  if (!approved.ok) throw new Error("unreachable");
  return approved.value;
}

interface FakeChain {
  streams: StreamView[];
  submitCalls: number;
  loseNextResponse: boolean;
}

function fakeChain(): FakeChain {
  return { streams: [], submitCalls: 0, loseNextResponse: false };
}

function adapterFor(
  chain: FakeChain,
  storage: ReturnType<typeof memoryStorage>,
  now: () => number,
) {
  return createPayrollChainAdapter({
    sender: SENDER,
    signer: async (xdr) => xdr,
    storage,
    networkLabel: "testnet",
    now,
    balance: async () => 10_000n,
    allowance: async () => 10_000n,
    listSenderStreams: async () => [...chain.streams],
    submitStream: async ({ sender, line, token, cancelable }) => {
      chain.submitCalls += 1;
      const id = String(100 + chain.submitCalls);
      const start = Math.floor(now() / 1000) + 1;
      chain.streams.push({
        id,
        sender,
        recipient: line.recipient,
        token,
        deposit: line.amount.toString(),
        withdrawn: "0",
        startTime: start,
        endTime: start + Number(line.durationSeconds),
        cancelable,
        status: "Active",
      });
      if (chain.loseNextResponse) {
        chain.loseNextResponse = false;
        throw new Error("network timeout: response lost");
      }
      return { streamId: id, txHash: `tx-${id}` };
    },
  });
}

describe("payroll chain adapter", () => {
  it("submits once and returns the journaled stream on repeat calls", async () => {
    const chain = fakeChain();
    const storage = memoryStorage();
    const adapter = adapterFor(chain, storage, () => NOW + 10);
    const run = makeRun();
    const line = run.lines[0];
    const key = lineIdempotencyKey(run.id, line);

    assert.equal(await adapter.lookupByIdempotencyKey(key, line), null);
    const first = await adapter.submitLine({ runId: run.id, line, idempotencyKey: key });
    assert.equal(chain.submitCalls, 1);
    assert.equal(first.streamId, "101");

    // Repeated lookup/submit is served from the committed journal.
    assert.equal((await adapter.lookupByIdempotencyKey(key, line))?.streamId, first.streamId);
    const second = await adapter.submitLine({ runId: run.id, line, idempotencyKey: key });
    assert.equal(second.streamId, first.streamId);
    assert.equal(chain.submitCalls, 1);
  });

  it("reconciles a lost response by adopting the on-chain stream, not recreating it", async () => {
    const chain = fakeChain();
    const storage = memoryStorage();
    const adapter = adapterFor(chain, storage, () => NOW + 10);
    const run = makeRun();
    const line = run.lines[0];
    const key = lineIdempotencyKey(run.id, line);

    chain.loseNextResponse = true;
    await assert.rejects(
      () => adapter.submitLine({ runId: run.id, line, idempotencyKey: key }),
      /response lost/,
    );
    assert.equal(chain.submitCalls, 1);
    assert.equal(chain.streams.length, 1);

    const reconciled = await adapter.lookupByIdempotencyKey(key, line);
    assert.equal(reconciled?.streamId, "101");
    const again = await adapter.submitLine({ runId: run.id, line, idempotencyKey: key });
    assert.equal(again.streamId, "101");
    assert.equal(chain.submitCalls, 1);
  });

  it("keeps duplicate identical lines on separate idempotency keys from adopting each other", async () => {
    const chain = fakeChain();
    const storage = memoryStorage();
    const adapter = adapterFor(chain, storage, () => NOW + 10);
    const run = makeRun([
      { id: "L0001", recipient: ALICE, asset: USDC, ratePerSecond: 1n, durationSeconds: 100n },
      { id: "L0002", recipient: ALICE, asset: USDC, ratePerSecond: 1n, durationSeconds: 100n },
    ]);
    const [lineA, lineB] = run.lines;
    const keyA = lineIdempotencyKey(run.id, lineA);
    const keyB = lineIdempotencyKey(run.id, lineB);

    const a = await adapter.submitLine({ runId: run.id, line: lineA, idempotencyKey: keyA });
    const b = await adapter.submitLine({ runId: run.id, line: lineB, idempotencyKey: keyB });
    assert.notEqual(a.streamId, b.streamId);
    assert.equal(chain.submitCalls, 2);
    assert.equal((await adapter.lookupByIdempotencyKey(keyB, lineB))?.streamId, b.streamId);
  });

  it("wires into executePayrollRun so a lost response resumes without double payment", async () => {
    const chain = fakeChain();
    const storage = memoryStorage();
    let clock = NOW + 10;
    const adapter = adapterFor(chain, storage, () => clock);
    const run = makeRun();
    const store = createLocalPayrollRunStore(null, "testnet");
    assert.equal(store.saveIfRevision(run, 0), true);
    const lostKey = lineIdempotencyKey(run.id, run.lines[1]);
    chain.loseNextResponse = true;

    // Make line 2 the first submission by marking line 1 succeeded.
    const withLineOneDone = {
      ...run,
      outcomes: {
        ...run.outcomes,
        L0001: { ...run.outcomes.L0001, status: "succeeded" as const, streamId: "99" },
      },
    };
    assert.equal(store.saveIfRevision(withLineOneDone, run.revision), true);
    const first = await executePayrollRun({
      run: withLineOneDone,
      adapter,
      now: () => clock,
      persist: (next, expected) => store.saveIfRevision(next, expected),
    });
    assert.equal(first.run.state, "partially_failed");
    assert.equal(first.run.outcomes.L0002?.status, "failed");
    assert.equal(chain.submitCalls, 1);

    clock = NOW + 20;
    const retried = await executePayrollRun({
      run: first.run,
      adapter,
      now: () => clock,
      retryFailed: true,
      persist: (next, expected) => store.saveIfRevision(next, expected),
    });
    assert.equal(retried.error, undefined);
    assert.equal(retried.run.state, "completed");
    assert.equal(retried.run.outcomes.L0002?.status, "succeeded");
    assert.equal(retried.run.outcomes.L0002?.streamId, "101");
    assert.equal(chain.submitCalls, 1);
    assert.equal(chain.streams.length, 1);
    assert.ok(lostKey);
  });

  it("exposes balance and allowance reads for the executor pre-check", async () => {
    const chain = fakeChain();
    const storage = memoryStorage();
    const adapter = adapterFor(chain, storage, () => NOW);
    assert.equal(await adapter.getBalance?.(USDC), 10_000n);
    assert.equal(await adapter.getAllowance?.(USDC), 10_000n);
  });
});
