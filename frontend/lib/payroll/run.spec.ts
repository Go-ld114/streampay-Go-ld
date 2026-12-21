import { describe, it } from "vitest";
import { strict as assert } from "node:assert";
import { Keypair } from "@stellar/stellar-sdk";

import {
  buildPayrollRunReport,
  claimPayrollExecution,
  createPayrollRun,
  editPayrollRun,
  executePayrollRun,
  lineIdempotencyKey,
  parsePayrollCsv,
  retryFailedLines,
  serializePayrollRunReportCsv,
  serializePayrollRunReportJson,
  summarizeRun,
  transitionPayrollRun,
  validateAndRecord,
  validatePayrollRun,
  type NewPayrollLineInput,
  type PayrollChainAdapter,
  type PayrollRun,
  type PayrollRunLine,
} from "./run.ts";
import { createLocalPayrollRunStore } from "./run-store.ts";

const ALICE = Keypair.random().publicKey();
const BOB = Keypair.random().publicKey();
const CAROL = Keypair.random().publicKey();
const CREATOR = Keypair.random().publicKey();
const USDC = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const EURC = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC5";
const NOW = 1_800_000_000_000;

const DEFAULT_LINES: NewPayrollLineInput[] = [
  { recipient: ALICE, asset: USDC, ratePerSecond: 2n, durationSeconds: 100n, department: "Eng" },
  { recipient: BOB, asset: USDC, ratePerSecond: 3n, durationSeconds: 100n, department: "Ops" },
];

function baseInput(lines: NewPayrollLineInput[] = DEFAULT_LINES) {
  return {
    id: "run-1",
    name: "December payroll",
    periodStart: "2026-12-01",
    periodEnd: "2026-12-31",
    creator: CREATOR,
    lines,
    now: NOW,
  };
}

function validatedRun(lines?: NewPayrollLineInput[]) {
  let run = createPayrollRun(baseInput(lines));
  const validated = validateAndRecord(run, { allowedAssets: [USDC, EURC, "native"] }, NOW);
  assert.equal(validated.ok, true);
  if (!validated.ok) throw new Error("unreachable");
  assert.equal(validated.value.report.valid, true);
  run = validated.value.run;
  const approved = transitionPayrollRun(run, "approved", {
    expectedRevision: run.revision,
    actor: CREATOR,
    now: NOW + 1,
  });
  assert.equal(approved.ok, true);
  if (!approved.ok) throw new Error("unreachable");
  return { run: approved.value, report: validated.value.report };
}

function fakeStoreWith(run: PayrollRun) {
  const store = createLocalPayrollRunStore(null, "testnet");
  assert.equal(store.saveIfRevision(run, 0), true);
  return store;
}

interface MockChain extends PayrollChainAdapter {
  created: Map<string, { streamId: string; txHash: string }>;
  submitCalls: string[];
  failOnce: (key: string, mode: "lost_response" | "error") => void;
}

function mockChain(options: {
  balance?: (asset: string) => bigint;
  allowance?: (asset: string) => bigint;
  afterCreate?: (key: string, line: PayrollRunLine) => void;
} = {}): MockChain {
  const created = new Map<string, { streamId: string; txHash: string }>();
  const submitCalls: string[] = [];
  const failures = new Map<string, "lost_response" | "error">();
  let nextId = 100;
  return {
    created,
    submitCalls,
    failOnce(key, mode) {
      failures.set(key, mode);
    },
    lookupByIdempotencyKey(key) {
      return created.get(key) ?? null;
    },
    async submitLine({ line, idempotencyKey }) {
      submitCalls.push(idempotencyKey);
      const mode = failures.get(idempotencyKey);
      if (mode) failures.delete(idempotencyKey);
      if (mode === "error") {
        throw new Error("contract error #26: DepositTransferFailed");
      }
      nextId += 1;
      const record = { streamId: `stream-${nextId}`, txHash: `tx-${nextId}` };
      // A lost response still created the stream on-chain before the throw.
      created.set(idempotencyKey, record);
      if (mode === "lost_response") {
        throw new Error("network timeout: response lost");
      }
      options.afterCreate?.(idempotencyKey, line);
      return record;
    },
    ...(options.balance ? { getBalance: options.balance } : {}),
    ...(options.allowance ? { getAllowance: options.allowance } : {}),
  };
}

describe("payroll run state machine", () => {
  it("guards transitions: no approval or execution before validation passes", () => {
    let run = createPayrollRun(baseInput());
    assert.equal(run.state, "draft");

    const unvalidated = transitionPayrollRun(run, "validated", { now: NOW });
    assert.equal(unvalidated.ok, false);
    assert.equal(!unvalidated.ok && unvalidated.error, "validation_required");

    const approveEarly = transitionPayrollRun(run, "approved", { now: NOW });
    assert.equal(approveEarly.ok, false);
    assert.equal(!approveEarly.ok && approveEarly.error, "invalid_transition");

    const draftExecution = claimPayrollExecution(run, { now: NOW });
    assert.equal(draftExecution.ok, false);

    // Invalid content: validation report is attached but the run stays in draft.
    const bad = createPayrollRun(
      baseInput([{ recipient: "not-an-address", asset: USDC, ratePerSecond: 1n, durationSeconds: 10n }]),
    );
    const rejected = validateAndRecord(bad, { allowedAssets: [USDC] }, NOW);
    assert.equal(rejected.ok, true);
    if (!rejected.ok) return;
    assert.equal(rejected.value.report.valid, false);
    assert.equal(rejected.value.run.state, "draft");
    assert.equal(claimPayrollExecution(rejected.value.run, { now: NOW }).ok, false);
    // Cannot transition the failed draft to validated either.
    assert.equal(
      transitionPayrollRun(rejected.value.run, "validated", { now: NOW }).ok,
      false,
    );

    // Fix the line -> validated -> approved -> execution allowed.
    const fixed = editPayrollRun(rejected.value.run, {
      lines: [
        {
          id: "L0001",
          recipient: ALICE,
          asset: USDC,
          ratePerSecond: 1n,
          durationSeconds: 10n,
          amount: 10n,
        },
      ],
    }, NOW + 1);
    assert.equal(fixed.ok, true);
    if (!fixed.ok) return;
    run = fixed.value;
    assert.equal(run.state, "draft");
    const validated = validateAndRecord(run, { allowedAssets: [USDC] }, NOW + 2);
    assert.equal(validated.ok, true);
    if (!validated.ok) return;
    assert.equal(validated.value.run.state, "validated");
    const approved = transitionPayrollRun(validated.value.run, "approved", {
      expectedRevision: validated.value.run.revision,
      now: NOW + 3,
    });
    assert.equal(approved.ok, true);

    // Stale revision is a conflict.
    const stale = transitionPayrollRun(validated.value.run, "approved", {
      expectedRevision: validated.value.run.revision - 1,
      now: NOW + 3,
    });
    assert.equal(stale.ok, false);
    assert.equal(!stale.ok && stale.error, "conflict");

    // Terminal state cannot transition.
    const completed = transitionPayrollRun(
      {
        ...approved.value,
        state: "executing",
        outcomes: Object.fromEntries(
          approved.value.lines.map((line) => [
            line.id,
            { ...approved.value.outcomes[line.id], status: "succeeded" as const },
          ]),
        ),
      },
      "completed",
      { now: NOW + 4 },
    );
    assert.equal(completed.ok, true);
    if (completed.ok) {
      assert.equal(transitionPayrollRun(completed.value, "executing", { now: NOW + 5 }).ok, false);
    }
  });
});

describe("payroll run validation", () => {
  it("produces a per-line report and per-asset totals in smallest units", () => {
    const run = createPayrollRun(
      baseInput([
        { recipient: ALICE, asset: USDC, ratePerSecond: 2n, durationSeconds: 100n, department: "Eng" },
        { recipient: BOB, asset: USDC, ratePerSecond: 3n, durationSeconds: 50n, department: "Ops" },
        { recipient: CAROL, asset: EURC, ratePerSecond: 1n, durationSeconds: 7n },
      ]),
    );
    const report = validatePayrollRun(run, { allowedAssets: [USDC, EURC] }, NOW);
    assert.equal(report.valid, true);
    assert.deepEqual(
      report.totals.map((t) => [t.asset, t.amount]),
      [
        [USDC, 350n],
        [EURC, 7n],
      ],
    );
    // Totals equal the line-item sums.
    for (const total of report.totals) {
      const sum = run.lines
        .filter((l) => l.asset === total.asset)
        .reduce((acc, l) => acc + l.amount, 0n);
      assert.equal(total.amount, sum);
    }
    assert.equal(report.lines.length, 3);
    assert.equal(report.lines.every((line) => line.valid), true);
  });

  it("flags invalid address, disallowed asset and policy bounds per line", () => {
    const run = createPayrollRun(
      baseInput([
        { recipient: "GBAD", asset: USDC, ratePerSecond: 1n, durationSeconds: 100n },
        { recipient: ALICE, asset: "COTHER", ratePerSecond: 1n, durationSeconds: 100n },
        { recipient: BOB, asset: USDC, ratePerSecond: 1n, durationSeconds: 100n },
      ]),
    );
    const report = validatePayrollRun(
      run,
      {
        allowedAssets: [USDC],
        policy: {
          minDeposit: "500",
          minDuration: 0,
          maxDuration: 1000,
          minRate: "0",
          maxRate: "0",
        },
      },
      NOW,
    );
    assert.equal(report.valid, false);
    const byLine = new Map(report.lines.map((l) => [l.lineId, l]));
    assert.equal(byLine.get("L0001")?.issues.some((i) => i.code === "invalid_address"), true);
    assert.equal(byLine.get("L0002")?.issues.some((i) => i.code === "asset_not_allowed"), true);
    assert.equal(byLine.get("L0003")?.issues.some((i) => i.code === "policy_bounds"), true);
  });

  it("warns on duplicate recipient+amount (not block) and blocks duplicate line ids", () => {
    const run = createPayrollRun(
      baseInput([
        { id: "L0001", recipient: ALICE, asset: USDC, ratePerSecond: 1n, durationSeconds: 100n },
        { id: "L0002", recipient: ALICE, asset: USDC, ratePerSecond: 1n, durationSeconds: 100n },
      ]),
    );
    const warnOnly = validatePayrollRun(run, { allowedAssets: [USDC] }, NOW);
    assert.equal(warnOnly.valid, true);
    assert.equal(warnOnly.warningCount, 2);
    assert.equal(
      warnOnly.lines.every((l) => l.issues.some((i) => i.code === "duplicate_recipient_amount")),
      true,
    );

    const dupIds = createPayrollRun(
      baseInput([
        { id: "L0001", recipient: ALICE, asset: USDC, ratePerSecond: 1n, durationSeconds: 100n },
        { id: "L0001", recipient: BOB, asset: USDC, ratePerSecond: 2n, durationSeconds: 100n },
      ]),
    );
    const blocked = validatePayrollRun(dupIds, { allowedAssets: [USDC] }, NOW);
    assert.equal(blocked.valid, false);
    assert.equal(
      blocked.lines.every((l) => l.issues.some((i) => i.code === "duplicate_line_id")),
      true,
    );
  });

  it("checks totals against sender balance and allowance", () => {
    const run = createPayrollRun(baseInput());
    const report = validatePayrollRun(
      run,
      {
        allowedAssets: [USDC],
        balanceByAsset: { [USDC]: 499n },
        allowanceByAsset: { [USDC]: 499n },
      },
      NOW,
    );
    assert.equal(report.valid, false);
    assert.equal(report.issues.some((i) => i.code === "insufficient_balance"), true);
    assert.equal(report.issues.some((i) => i.code === "insufficient_allowance"), true);

    const ok = validatePayrollRun(
      run,
      { allowedAssets: [USDC], balanceByAsset: { [USDC]: 500n }, allowanceByAsset: { [USDC]: 500n } },
      NOW,
    );
    assert.equal(ok.valid, true);
  });

  it("parses payroll CSV through the shared batch parser", () => {
    const csv = [
      "address,rate,duration,asset,department",
      `${ALICE},25,3600,${USDC},Eng`,
      `${BOB},10,60,,Ops`,
    ].join("\n");
    const lines = parsePayrollCsv(csv, { asset: "native" });
    assert.equal(lines.length, 2);
    assert.equal(lines[0].asset, USDC);
    assert.equal(lines[0].department, "Eng");
    assert.equal(lines[0].ratePerSecond, 25n);
    assert.equal(lines[0].durationSeconds, 3600n);
    assert.equal(lines[1].asset, "native");
    assert.equal(lines[1].department, "Ops");

    assert.throws(() => parsePayrollCsv(`${ALICE},1,10\n${BOB},x,10`), /whole numbers/);
    assert.throws(() => parsePayrollCsv(`${ALICE},1,3155760001`), /100-year stream limit/);
  });
});

describe("payroll run execution and resume", () => {
  it("executes approved lines, chunks them, and reports progress for 500+ lines", async () => {
    const many = Array.from({ length: 520 }, (_, i) => ({
      recipient: Keypair.random().publicKey(),
      asset: i % 2 === 0 ? USDC : EURC,
      ratePerSecond: 1n,
      durationSeconds: 10n,
    }));
    const { run } = validatedRun(many);
    const store = fakeStoreWith(run);
    const chain = mockChain();
    const chunksSeen = new Set<number>();
    let progressEvents = 0;
    const result = await executePayrollRun({
      run,
      adapter: chain,
      now: () => NOW + 10,
      chunkSize: 25,
      persist: (next, expected) => store.saveIfRevision(next, expected),
      onProgress: (p) => {
        progressEvents += 1;
        chunksSeen.add(p.chunkIndex);
      },
    });
    assert.equal(result.claimed, true);
    assert.equal(result.error, undefined);
    assert.equal(result.run.state, "completed");
    assert.equal(summarizeRun(result.run).succeeded, 520);
    assert.equal(chain.created.size, 520);
    assert.equal(progressEvents >= 520, true);
    // 520 lines / 25 per chunk = 21 chunks (indices 0..20).
    assert.equal(chunksSeen.size >= 20, true);
    assert.equal(store.get(run.id)?.state, "completed");
    const report = buildPayrollRunReport(result.run);
    const usdcTotal = report.totals.find((t) => t.asset === USDC);
    assert.equal(usdcTotal?.amount, (260n * 10n).toString());
  });

  it("resumes after being killed mid-run and creates each stream exactly once", async () => {
    const { run } = validatedRun();
    const store = fakeStoreWith(run);
    const chain = mockChain();

    // Kill the executor after the first line is persisted.
    let saves = 0;
    await assert.rejects(
      () =>
        executePayrollRun({
          run,
          adapter: chain,
          now: () => NOW + 10,
          leaseTtlMs: 1000,
          persist: (next, expected) => {
            saves += 1;
            // save 1 = claim, save 2 = line 1 submitting, save 3 = line 1 succeeded
            if (saves === 4) throw new Error("process killed");
            return store.saveIfRevision(next, expected);
          },
        }),
      /process killed/,
    );

    const crashed = store.get(run.id);
    assert.ok(crashed);
    assert.equal(crashed!.state, "executing");
    assert.equal(summarizeRun(crashed!).succeeded, 1);
    assert.equal(chain.submitCalls.length, 1);

    // Resume with a fresh executor after the lease expires.
    const resumed = await executePayrollRun({
      run: crashed!,
      adapter: chain,
      now: () => NOW + 10 + 5000,
      leaseTtlMs: 1000,
      persist: (next, expected) => store.saveIfRevision(next, expected),
    });
    assert.equal(resumed.claimed, true);
    assert.equal(resumed.error, undefined);
    assert.equal(resumed.run.state, "completed");
    assert.equal(chain.created.size, 2);
    // Line 1 was never submitted again.
    assert.equal(chain.submitCalls.length, 2);
    assert.equal(resumed.run.outcomes["L0001"]?.status, "succeeded");
    assert.equal(resumed.run.outcomes["L0002"]?.status, "succeeded");
  });

  it("reconciles a line that succeeded on-chain but whose response was lost", async () => {
    const { run } = validatedRun();
    const store = fakeStoreWith(run);
    const chain = mockChain();
    const lostKey = lineIdempotencyKey(run.id, run.lines[1]);
    chain.failOnce(lostKey, "lost_response");

    const first = await executePayrollRun({
      run,
      adapter: chain,
      now: () => NOW + 10,
      persist: (next, expected) => store.saveIfRevision(next, expected),
    });
    assert.equal(first.run.state, "partially_failed");
    assert.equal(first.run.outcomes["L0001"]?.status, "succeeded");
    assert.equal(first.run.outcomes["L0002"]?.status, "failed");
    // The lost-response line did create its stream on-chain.
    assert.equal(chain.created.size, 2);

    const retried = await executePayrollRun({
      run: first.run,
      adapter: chain,
      now: () => NOW + 20,
      retryFailed: true,
      persist: (next, expected) => store.saveIfRevision(next, expected),
    });
    assert.equal(retried.run.state, "completed");
    assert.equal(retried.run.outcomes["L0002"]?.status, "succeeded");
    assert.equal(retried.run.outcomes["L0002"]?.streamId, chain.created.get(lostKey)?.streamId);
    // No second create for the reconciled line; L0001 untouched.
    assert.equal(chain.created.size, 2);
    assert.equal(chain.submitCalls.filter((k) => k === lostKey).length, 1);
    assert.equal(
      chain.submitCalls.filter((k) => k === lineIdempotencyKey(run.id, run.lines[0])).length,
      1,
    );
  });

  it("retries failed lines only without touching succeeded lines", async () => {
    const { run } = validatedRun();
    const store = fakeStoreWith(run);
    const chain = mockChain();
    const failKey = lineIdempotencyKey(run.id, run.lines[1]);
    chain.failOnce(failKey, "error");

    const first = await executePayrollRun({
      run,
      adapter: chain,
      now: () => NOW + 10,
      persist: (next, expected) => store.saveIfRevision(next, expected),
    });
    assert.equal(first.run.state, "partially_failed");
    assert.equal(summarizeRun(first.run).failed, 1);
    assert.equal(first.run.outcomes["L0002"]?.error?.includes("DepositTransferFailed"), true);

    const retryPrepared = retryFailedLines(first.run, NOW + 20);
    assert.equal(retryPrepared.ok, true);
    if (!retryPrepared.ok) return;
    assert.equal(retryPrepared.value.outcomes["L0001"]?.status, "succeeded");
    assert.equal(retryPrepared.value.outcomes["L0002"]?.status, "pending");

    const retried = await executePayrollRun({
      run: first.run,
      adapter: chain,
      now: () => NOW + 21,
      retryFailed: true,
      persist: (next, expected) => store.saveIfRevision(next, expected),
    });
    assert.equal(retried.run.state, "completed");
    assert.equal(chain.created.size, 2);
    assert.equal(chain.submitCalls.length, 3); // L1 once, L2 failed once + retried once
    assert.equal(
      chain.submitCalls.filter((k) => k === lineIdempotencyKey(run.id, run.lines[0])).length,
      1,
    );
  });

  it("halts cleanly when sender balance drops between chunks, leaving later lines pending", async () => {
    const lines = [
      { recipient: ALICE, asset: USDC, ratePerSecond: 1n, durationSeconds: 100n },
      { recipient: BOB, asset: USDC, ratePerSecond: 1n, durationSeconds: 100n },
      { recipient: CAROL, asset: USDC, ratePerSecond: 1n, durationSeconds: 100n },
    ];
    const { run } = validatedRun(lines);
    const store = fakeStoreWith(run);
    // First chunk (2 lines = 200) is covered; balance then drops to 150 for chunk 2.
    let balance = 200n;
    const chain = mockChain({
      balance: () => balance,
      allowance: () => 10_000n,
      afterCreate: () => {
        balance = 50n;
      },
    });
    const result = await executePayrollRun({
      run,
      adapter: chain,
      now: () => NOW + 10,
      chunkSize: 2,
      persist: (next, expected) => store.saveIfRevision(next, expected),
    });
    assert.equal(result.error, undefined);
    assert.equal(result.run.state, "partially_failed");
    assert.equal(result.run.haltReason?.startsWith("insufficient_balance:"), true);
    assert.equal(result.run.outcomes["L0001"]?.status, "succeeded");
    assert.equal(result.run.outcomes["L0002"]?.status, "succeeded");
    assert.equal(result.run.outcomes["L0003"]?.status, "pending");
    assert.equal(chain.submitCalls.length, 2);
    assert.equal(chain.created.size, 2);
  });

  it("is conflict-safe when two operators open the same run", async () => {
    const { run } = validatedRun();
    const store = fakeStoreWith(run);

    // Claiming the same revision twice: second operator conflicts.
    const claimA = claimPayrollExecution(run, { token: "op-a", now: NOW + 10 });
    const claimB = claimPayrollExecution(run, { token: "op-b", now: NOW + 10 });
    assert.equal(claimA.ok && claimB.ok, true);
    if (!claimA.ok || !claimB.ok) return;
    assert.equal(store.saveIfRevision(claimA.value.run, run.revision), true);
    assert.equal(store.saveIfRevision(claimB.value.run, run.revision), false);

    // A live lease blocks every other claim, including a resume with the same
    // token — there is no no-op "already mine" success path.
    const executing = store.get(run.id)!;
    const sameTokenResume = claimPayrollExecution(executing, {
      token: "op-a",
      now: NOW + 20,
      leaseTtlMs: 1000,
    });
    assert.equal(sameTokenResume.ok, false);
    assert.equal(!sameTokenResume.ok && sameTokenResume.error, "conflict");
    const otherOperator = claimPayrollExecution(executing, {
      token: "op-b",
      now: NOW + 20,
      leaseTtlMs: 1000,
    });
    assert.equal(otherOperator.ok, false);
    assert.equal(!otherOperator.ok && otherOperator.error, "conflict");

    // After the lease expires a takeover is allowed, with a new revision.
    const takeover = claimPayrollExecution(executing, {
      token: "op-b",
      now: NOW + 10 + 1000,
      leaseTtlMs: 1000,
    });
    assert.equal(takeover.ok, true);
    if (!takeover.ok) return;
    assert.equal(takeover.value.run.revision, executing.revision + 1);
    assert.equal(takeover.value.run.executionToken, "op-b");

    // Two concurrent executors from the same approved snapshot: only one claims.
    const store2 = fakeStoreWith(run);
    const first = run;
    const chain2 = mockChain();
    const [execA, execB] = await Promise.all([
      executePayrollRun({
        run: first,
        adapter: chain2,
        token: "op-a2",
        now: () => NOW + 100,
        leaseTtlMs: 60_000,
        persist: (next, expected) => store2.saveIfRevision(next, expected),
      }),
      executePayrollRun({
        run: first,
        adapter: chain2,
        token: "op-b2",
        now: () => NOW + 100,
        leaseTtlMs: 60_000,
        persist: (next, expected) => store2.saveIfRevision(next, expected),
      }),
    ]);
    const results = [execA, execB];
    assert.equal(results.filter((r) => r.claimed).length, 1);
    const loser = results.find((r) => !r.claimed);
    assert.equal(loser?.error, "conflict");
    const winner = results.find((r) => r.claimed);
    assert.equal(winner?.run.state, "completed");
    assert.equal(chain2.created.size, 2);
    assert.equal(chain2.submitCalls.length, 2);
  });

  it("renews the lease on every line so an active long run cannot be taken over", async () => {
    const { run } = validatedRun();
    const store = fakeStoreWith(run);
    const chain = mockChain();
    let now = NOW + 10;
    let heartbeatChecks = 0;
    let checkedHeartbeat = false;

    const result = await executePayrollRun({
      run,
      adapter: chain,
      token: "op-a",
      now: () => now,
      leaseTtlMs: 1000,
      persist: (next, expected) => {
        const saved = store.saveIfRevision(next, expected);
        if (!saved) return false;
        if (
          !checkedHeartbeat &&
          next.state === "executing" &&
          next.outcomes["L0001"]?.status === "succeeded"
        ) {
          checkedHeartbeat = true;
          // Move past the ORIGINAL claim TTL but stay inside the renewed lease.
          // The line-1 heartbeat was written at now; the claim was 800ms older.
          const probe = now + 300;
          const stored = store.get(run.id)!;
          const tryOther = claimPayrollExecution(stored, {
            token: "op-b",
            now: probe,
            leaseTtlMs: 1000,
          });
          assert.equal(tryOther.ok, false);
          assert.equal(!tryOther.ok && tryOther.error, "conflict");
          heartbeatChecks += 1;
          now = probe;
        } else if (
          next.state === "executing" &&
          next.outcomes["L0001"]?.status === "submitting"
        ) {
          // Time passes before the first line outcome is persisted: the lease
          // heartbeat at the outcome write is what keeps ownership alive.
          now = NOW + 10 + 800;
        }
        return true;
      },
    });

    assert.equal(result.error, undefined);
    assert.equal(result.run.state, "completed");
    assert.equal(heartbeatChecks, 1);
    assert.equal(chain.created.size, 2);
  });

  it("stops a stale executor after a takeover so the run is never paid twice", async () => {
    const { run } = validatedRun();
    const store = fakeStoreWith(run);
    const chain = mockChain();
    let now = NOW + 10;
    let tookOver = false;

    const staleResult = await executePayrollRun({
      run,
      adapter: chain,
      token: "op-a",
      now: () => now,
      leaseTtlMs: 1000,
      persist: (next, expected) => {
        const saved = store.saveIfRevision(next, expected);
        if (!saved) return false;
        if (
          !tookOver &&
          next.state === "executing" &&
          next.outcomes["L0001"]?.status === "succeeded"
        ) {
          tookOver = true;
          const stale = store.get(run.id)!;
          const takeoverNow = NOW + 10 + 5000;
          const taken = claimPayrollExecution(stale, {
            token: "op-b",
            now: takeoverNow,
            leaseTtlMs: 1000,
          });
          assert.equal(taken.ok, true);
          if (!taken.ok) return false;
          assert.equal(store.saveIfRevision(taken.value.run, stale.revision), true);
          now = takeoverNow;
        }
        return true;
      },
    });

    // Old operator lost the lease before line 2: conflict, no second submit.
    assert.equal(staleResult.claimed, true);
    assert.equal(staleResult.error, "conflict");
    assert.equal(chain.submitCalls.length, 1);
    const takenRun = store.get(run.id)!;
    assert.equal(takenRun.state, "executing");
    assert.equal(takenRun.executionToken, "op-b");

    // The new operator resumes from the taken-over record and completes once.
    const resumed = await executePayrollRun({
      run: takenRun,
      adapter: chain,
      token: "op-b",
      now: () => NOW + 10 + 10_000,
      leaseTtlMs: 1000,
      persist: (next, expected) => store.saveIfRevision(next, expected),
    });
    assert.equal(resumed.error, undefined);
    assert.equal(resumed.run.state, "completed");
    assert.equal(chain.created.size, 2);
    assert.equal(chain.submitCalls.length, 2);
  });

  it("exports JSON and CSV run reports whose totals match line sums", () => {
    const { run } = validatedRun([
      { recipient: ALICE, asset: USDC, ratePerSecond: 2n, durationSeconds: 100n },
      { recipient: BOB, asset: USDC, ratePerSecond: 3n, durationSeconds: 100n },
    ]);
    const report = buildPayrollRunReport(run, "2026-12-19T00:00:00.000Z");
    assert.deepEqual(report.totals, [{ asset: USDC, amount: "500", lineCount: 2 }]);
    const fromLines = report.lines.reduce((sum, line) => sum + BigInt(line.amount), 0n);
    assert.equal(fromLines, BigInt(report.totals[0].amount));

    const json = JSON.parse(serializePayrollRunReportJson(report)) as typeof report;
    assert.equal(json.totals[0].amount, "500");
    assert.equal(json.lines.length, 2);

    const csv = serializePayrollRunReportCsv(report);
    const rows = csv.trim().split("\n");
    assert.equal(rows[0].startsWith("run_id,line_id,recipient,asset"), true);
    assert.equal(rows.length, 4); // header + 2 lines + total row
    const totalRow = rows[3].split(",");
    assert.equal(totalRow[1], "__TOTAL__");
    assert.equal(totalRow[7], "500");
  });

  it("persists and reloads runs with bigint amounts and conflict-safe writes", () => {
    const { run } = validatedRun();
    const store = createLocalPayrollRunStore(null, "testnet");
    assert.equal(store.saveIfRevision(run, 0), true);
    assert.equal(store.saveIfRevision(run, 0), false); // already exists
    const loaded = store.get(run.id);
    assert.ok(loaded);
    assert.equal(loaded!.lines[0].amount, 200n);
    assert.equal(loaded!.validation?.totals[0].amount, 500n);
    assert.equal(store.list().length, 1);
  });
});
