/**
 * Payroll run lifecycle (issue #779).
 *
 * A payroll run is a reviewed, executable, resumable unit of work:
 *
 *   draft -> validated -> approved -> executing -> completed | partially_failed
 *
 * Pure state machine + validation + chunked, idempotent execution. All I/O
 * (chain reads/writes, persistence) is injected, so the same code runs in the
 * browser, in tests with a mocked chain, and against a server-side store.
 *
 * Money rules
 * -----------
 * Amounts, rates and durations are `bigint` in smallest token units end to
 * end. They only become decimal strings at the JSON/CSV boundary. No amount
 * is ever routed through a JavaScript `number`.
 *
 * Persistence choice
 * ------------------
 * Runs persist in frontend storage by default (`run-store.ts`): the run
 * contains employee addresses, departments and salaries, so keeping it in the
 * browser avoids sending payroll data to a shared server. The trade-off is
 * that two operators on different devices cannot see the same run; an
 * indexer-backed store implements the same `RunStoreBackend` interface when
 * multi-operator visibility is needed (see docs/PAYROLL_RUNS.md).
 *
 * Duplicate lines
 * ---------------
 * Two lines with the same recipient + asset + amount are a WARNING, not a
 * block: split payments and monthly instalments are legitimate. A duplicate
 * line id is an ERROR because it breaks outcome/idempotency identity.
 *
 * Idempotency
 * -----------
 * Every line has a key derived from the run id and the line identity
 * (id + content). Before any submission the executor asks the chain adapter
 * for a stream already created under that key. A crash after the chain
 * accepted a line (lost response) therefore reconciles on resume instead of
 * paying twice.
 */

import { hash } from "@stellar/stellar-sdk";

import { parseBatchCsv } from "../batch.ts";
import type { Formatter } from "../i18n/format.ts";
import { MAX_BATCH, MAX_DURATION_SECONDS } from "../protocol-limits.ts";
import type { StreamPolicyView } from "../stream-types.ts";
import {
  validateDeposit,
  validateRecipientAddress,
} from "../stream-validation.ts";

export const PAYROLL_RUN_SCHEMA_VERSION = "1.0.0";
export const PAYROLL_RUN_REPORT_SCHEMA_VERSION = "1.0.0";
export const DEFAULT_EXECUTION_LEASE_MS = 5 * 60 * 1000;
/** Transaction footprint proxy: lines per submission chunk (contract MAX_BATCH). */
export const DEFAULT_CHUNK_SIZE = MAX_BATCH;

const I128_MAX = (1n << 127n) - 1n;

export type PayrollRunState =
  | "draft"
  | "validated"
  | "approved"
  | "executing"
  | "completed"
  | "partially_failed";

export type LineOutcomeStatus = "pending" | "submitting" | "succeeded" | "failed";

export interface PayrollRunLine {
  /** Stable line identity within the run. */
  id: string;
  recipient: string;
  /** Token contract id, or "native". */
  asset: string;
  /** Smallest token units per second. */
  ratePerSecond: bigint;
  durationSeconds: bigint;
  /** Deposit = ratePerSecond * durationSeconds, in smallest token units. */
  amount: bigint;
  department?: string;
  label?: string;
}

export interface PayrollLineOutcome {
  idempotencyKey: string;
  status: LineOutcomeStatus;
  streamId?: string;
  txHash?: string;
  error?: string;
  attempts: number;
  updatedAt?: number;
}

export interface ValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
}

export interface LineValidationReport {
  lineId: string;
  valid: boolean;
  issues: ValidationIssue[];
}

export interface AssetTotal {
  asset: string;
  amount: bigint;
  lineCount: number;
}

export interface PayrollValidationReport {
  runId: string;
  contentHash: string;
  checkedAt: number;
  valid: boolean;
  errorCount: number;
  warningCount: number;
  totals: AssetTotal[];
  lines: LineValidationReport[];
  issues: ValidationIssue[];
}

export interface PayrollRun {
  id: string;
  name: string;
  /** Inclusive pay period start, YYYY-MM-DD (UTC). */
  periodStart: string;
  /** Inclusive pay period end, YYYY-MM-DD (UTC). */
  periodEnd: string;
  creator: string;
  lines: PayrollRunLine[];
  outcomes: Record<string, PayrollLineOutcome>;
  state: PayrollRunState;
  /** Optimistic concurrency version; bumped on every persisted change. */
  revision: number;
  createdAt: number;
  updatedAt: number;
  validation?: PayrollValidationReport;
  approvedAt?: number;
  approvedBy?: string;
  executionToken?: string;
  executionStartedAt?: number;
  haltReason?: string;
}

export type RunErrorCode =
  | "invalid_transition"
  | "invalid_run"
  | "validation_required"
  | "validation_failed"
  | "conflict"
  | "not_found"
  | "invalid_state";

export type RunResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: RunErrorCode; message: string };

function fail<T>(error: RunErrorCode, message: string): RunResult<T> {
  return { ok: false, error, message };
}

// ---------------------------------------------------------------------------
// Content identity + idempotency keys
// ---------------------------------------------------------------------------

function sha256Hex(text: string): string {
  const digest = hash(new TextEncoder().encode(text));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function lineIdentity(line: PayrollRunLine): string {
  return [
    line.id,
    line.recipient,
    line.asset,
    line.ratePerSecond.toString(),
    line.durationSeconds.toString(),
    line.amount.toString(),
    line.department ?? "",
    line.label ?? "",
  ].join("|");
}

/** SHA-256 over the run content that validation and approval bind to. */
export function payrollRunContentHash(run: PayrollRun): string {
  return sha256Hex(
    [
      run.id,
      run.name,
      run.periodStart,
      run.periodEnd,
      run.creator,
      ...run.lines.map(lineIdentity),
    ].join("\n"),
  );
}

/**
 * Idempotency key for one line: derived from the run id and the line's
 * stable identity (id + content). Checked before every submission.
 */
export function lineIdempotencyKey(runId: string, line: PayrollRunLine): string {
  return `sp-payroll-v1-${sha256Hex(`${runId}\n${lineIdentity(line)}`)}`;
}

export function nextLineId(index: number): string {
  return `L${String(index + 1).padStart(4, "0")}`;
}

// ---------------------------------------------------------------------------
// Construction + CSV import (reuses lib/batch.ts parsing)
// ---------------------------------------------------------------------------

export interface NewPayrollLineInput {
  id?: string;
  recipient: string;
  asset: string;
  ratePerSecond: bigint;
  durationSeconds: bigint;
  department?: string;
  label?: string;
}

export function makePayrollLine(
  input: NewPayrollLineInput,
  index = 0,
): PayrollRunLine {
  const amount = input.ratePerSecond * input.durationSeconds;
  return {
    id: input.id ?? nextLineId(index),
    recipient: input.recipient,
    asset: input.asset,
    ratePerSecond: input.ratePerSecond,
    durationSeconds: input.durationSeconds,
    amount,
    ...(input.department !== undefined ? { department: input.department } : {}),
    ...(input.label !== undefined ? { label: input.label } : {}),
  };
}

export interface CreatePayrollRunInput {
  id?: string;
  name: string;
  periodStart: string;
  periodEnd: string;
  creator: string;
  lines: NewPayrollLineInput[];
  now?: number;
}

export function createPayrollRun(input: CreatePayrollRunInput): PayrollRun {
  const now = input.now ?? Date.now();
  const lines = input.lines.map((line, index) => makePayrollLine(line, index));
  const id =
    input.id ??
    `run-${sha256Hex(
      `${input.name}\n${input.periodStart}\n${input.periodEnd}\n${input.creator}\n${lines
        .map(lineIdentity)
        .join("\n")}`,
    ).slice(0, 16)}`;
  const outcomes: Record<string, PayrollLineOutcome> = {};
  for (const line of lines) {
    outcomes[line.id] = {
      idempotencyKey: lineIdempotencyKey(id, line),
      status: "pending",
      attempts: 0,
    };
  }
  return {
    id,
    name: input.name,
    periodStart: input.periodStart,
    periodEnd: input.periodEnd,
    creator: input.creator,
    lines,
    outcomes,
    state: "draft",
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Parses a payroll CSV into line inputs. The first three columns
 * (`address,rate,duration`) are handed to `parseBatchCsv` so syntax, positivity,
 * duration cap and i128 deposit checks are the shared batch rules. Two optional
 * columns add `asset` and `department`:
 *
 *   address,rate,duration,asset,department
 *   G...,2500000,2592000,USDC,Engineering
 */
export function parsePayrollCsv(
  csv: string,
  options: { asset?: string; department?: string } = {},
): NewPayrollLineInput[] {
  const projected: string[] = [];
  const meta: { asset?: string; department?: string }[] = [];
  let headerSeen = false;
  for (const raw of csv.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const cols = line.split(",").map((col) => col.trim());
    if (
      !headerSeen &&
      cols.length >= 3 &&
      cols[0].toLowerCase() === "address" &&
      cols[1].toLowerCase() === "rate" &&
      cols[2].toLowerCase() === "duration"
    ) {
      headerSeen = true;
      projected.push(cols.slice(0, 3).join(","));
      continue;
    }
    if (cols.length < 3 || cols.length > 5) {
      throw new Error(
        "CSV row must have address,rate,duration with optional asset,department.",
      );
    }
    projected.push(cols.slice(0, 3).join(","));
    meta.push({
      asset: cols[3] || undefined,
      department: cols[4] || undefined,
    });
  }
  const entries = parseBatchCsv(projected.join("\n"));
  return entries.map((entry, index) => {
    // parseBatchCsv enforces rate * duration == deposit and the i128 cap.
    const ratePerSecond = BigInt(entry.deposit) / BigInt(entry.duration);
    const durationSeconds = BigInt(entry.duration);
    const amount = ratePerSecond * durationSeconds;
    if (amount !== BigInt(entry.deposit)) {
      // Should not happen: parseBatchCsv computes deposit = rate * duration.
      throw new Error(`CSV row ${index + 1}: amount is not rate × duration.`);
    }
    return {
      recipient: entry.recipient,
      asset: meta[index]?.asset ?? options.asset ?? "native",
      ratePerSecond,
      durationSeconds,
      ...(meta[index]?.department ?? options.department
        ? { department: meta[index]?.department ?? options.department }
        : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// State machine (guarded transitions)
// ---------------------------------------------------------------------------

const TRANSITIONS: Record<PayrollRunState, readonly PayrollRunState[]> = {
  draft: ["validated"],
  validated: ["approved", "draft"],
  approved: ["executing", "draft"],
  executing: ["completed", "partially_failed"],
  partially_failed: ["executing", "completed"],
  completed: [],
};

export function canTransition(from: PayrollRunState, to: PayrollRunState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function allOutcomesSucceeded(run: PayrollRun): boolean {
  return run.lines.every(
    (line) => run.outcomes[line.id]?.status === "succeeded",
  );
}

function validationIsCurrent(run: PayrollRun): boolean {
  return (
    run.validation !== undefined &&
    run.validation.valid &&
    run.validation.runId === run.id &&
    run.validation.contentHash === payrollRunContentHash(run)
  );
}

export interface TransitionContext {
  expectedRevision?: number;
  actor?: string;
  now?: number;
}

/**
 * Guarded state transition. Checks the transition table, the validation /
 * approval preconditions, and the optimistic revision. Returns a new run with
 * the revision bumped; callers persist it with `saveIfRevision`.
 */
export function transitionPayrollRun(
  run: PayrollRun,
  to: PayrollRunState,
  context: TransitionContext = {},
): RunResult<PayrollRun> {
  const now = context.now ?? Date.now();
  if (context.expectedRevision !== undefined && run.revision !== context.expectedRevision) {
    return fail(
      "conflict",
      `Run ${run.id} changed (expected revision ${context.expectedRevision}, found ${run.revision}).`,
    );
  }
  if (!canTransition(run.state, to)) {
    return fail(
      "invalid_transition",
      `Cannot move run ${run.id} from ${run.state} to ${to}.`,
    );
  }
  if (to === "validated" && !validationIsCurrent(run)) {
    return fail("validation_required", "Run needs a passing validation for its current content.");
  }
  if (to === "approved" && !validationIsCurrent(run)) {
    return fail(
      "validation_required",
      "Run cannot be approved before validation passes for its current content.",
    );
  }
  if (to === "completed" && !allOutcomesSucceeded(run)) {
    return fail("invalid_state", "Run cannot complete while lines are not all succeeded.");
  }
  const next: PayrollRun = {
    ...run,
    state: to,
    revision: run.revision + 1,
    updatedAt: now,
  };
  if (to === "approved") {
    next.approvedAt = now;
    if (context.actor) next.approvedBy = context.actor;
  }
  if (to === "executing") {
    next.executionToken = undefined;
    next.executionStartedAt = undefined;
    next.haltReason = undefined;
  }
  if (to === "completed" || to === "partially_failed") {
    next.executionToken = undefined;
    next.executionStartedAt = undefined;
  }
  return { ok: true, value: next };
}

/**
 * Validates the run and stores the report. A passing report moves a draft run
 * to `validated` (in one revision bump); a failing report leaves it in draft
 * with the line-level report attached so the operator can fix it.
 */
export function validateAndRecord(
  run: PayrollRun,
  context: PayrollValidationContext,
  now: number = Date.now(),
): RunResult<{ run: PayrollRun; report: PayrollValidationReport }> {
  const report = validatePayrollRun(run, context, now);
  if (!report.valid) {
    return {
      ok: true,
      value: {
        run: {
          ...run,
          validation: report,
          state: run.state === "draft" ? "draft" : "draft",
          revision: run.revision + 1,
          updatedAt: now,
          approvedAt: undefined,
          approvedBy: undefined,
        },
        report,
      },
    };
  }
  const withReport: PayrollRun = { ...run, validation: report };
  if (run.state === "draft") {
    const moved = transitionPayrollRun(withReport, "validated", {
      expectedRevision: run.revision,
      now,
    });
    if (!moved.ok) return moved;
    return { ok: true, value: { run: moved.value, report } };
  }
  if (run.state === "validated") {
    return {
      ok: true,
      value: {
        run: { ...withReport, revision: run.revision + 1, updatedAt: now },
        report,
      },
    };
  }
  return fail("invalid_state", `Cannot validate run in state ${run.state}.`);
}

/** Edits a not-yet-executing run; invalidates validation/approval and bumps revision. */
export function editPayrollRun(
  run: PayrollRun,
  patch: Partial<Pick<PayrollRun, "name" | "periodStart" | "periodEnd" | "lines">>,
  now: number = Date.now(),
): RunResult<PayrollRun> {
  if (run.state !== "draft" && run.state !== "validated" && run.state !== "approved") {
    return fail("invalid_state", `Cannot edit run in state ${run.state}.`);
  }
  const lines = patch.lines ?? run.lines;
  const outcomes: Record<string, PayrollLineOutcome> = {};
  for (const line of lines) {
    const previous = run.outcomes[line.id];
    outcomes[line.id] = {
      idempotencyKey: lineIdempotencyKey(run.id, line),
      status: "pending",
      attempts: previous?.attempts ?? 0,
    };
  }
  return {
    ok: true,
    value: {
      ...run,
      ...patch,
      lines,
      outcomes,
      state: "draft",
      validation: undefined,
      approvedAt: undefined,
      approvedBy: undefined,
      revision: run.revision + 1,
      updatedAt: now,
    },
  };
}

// ---------------------------------------------------------------------------
// Validation (reuses lib/stream-validation.ts + lib/batch.ts rules)
// ---------------------------------------------------------------------------

export interface PayrollValidationContext {
  /** Assets allowed for this payroll org (token contract id or "native"). */
  allowedAssets?: string[];
  /** Optional governance policy, global or per asset. */
  policy?: StreamPolicyView | null;
  policyByAsset?: Record<string, StreamPolicyView | null | undefined>;
  /** Sender balances / allowances per asset, smallest units. */
  balanceByAsset?: Record<string, bigint>;
  allowanceByAsset?: Record<string, bigint>;
}

const validationFormatter = ((key: string) => key) as unknown as Formatter;

export function totalsByAsset(lines: PayrollRunLine[]): AssetTotal[] {
  const totals = new Map<string, { amount: bigint; lineCount: number }>();
  for (const line of lines) {
    const current = totals.get(line.asset) ?? { amount: 0n, lineCount: 0 };
    current.amount += line.amount;
    current.lineCount += 1;
    totals.set(line.asset, current);
  }
  return [...totals.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([asset, value]) => ({ asset, amount: value.amount, lineCount: value.lineCount }));
}

export function validatePayrollRun(
  run: PayrollRun,
  context: PayrollValidationContext = {},
  now: number = Date.now(),
): PayrollValidationReport {
  const issues: ValidationIssue[] = [];
  const lines: LineValidationReport[] = [];

  if (!run.name.trim()) {
    issues.push({ severity: "error", code: "name_required", message: "Run name is required." });
  }
  if (!run.periodStart || !run.periodEnd || run.periodEnd < run.periodStart) {
    issues.push({
      severity: "error",
      code: "invalid_period",
      message: "Pay period end must be on or after the start date.",
    });
  }
  if (run.lines.length === 0) {
    issues.push({
      severity: "error",
      code: "empty_run",
      message: "A payroll run needs at least one line item.",
    });
  }

  const idCounts = new Map<string, number>();
  for (const line of run.lines) {
    idCounts.set(line.id, (idCounts.get(line.id) ?? 0) + 1);
  }

  const duplicateKey = (line: PayrollRunLine) =>
    `${line.recipient}|${line.asset}|${line.amount.toString()}`;
  const recipientAmountCounts = new Map<string, number>();
  for (const line of run.lines) {
    const key = duplicateKey(line);
    recipientAmountCounts.set(key, (recipientAmountCounts.get(key) ?? 0) + 1);
  }

  for (const line of run.lines) {
    const lineIssues: ValidationIssue[] = [];
    const pushError = (code: string, message: string) =>
      lineIssues.push({ severity: "error", code, message });

    if ((idCounts.get(line.id) ?? 0) > 1) {
      pushError("duplicate_line_id", `Line id ${line.id} is used more than once.`);
    }

    const addressIssue = validateRecipientAddress(line.recipient, validationFormatter);
    if (addressIssue) {
      pushError("invalid_address", `Recipient ${line.recipient || "(empty)"} is not a valid Stellar address.`);
    }

    if (!line.asset.trim()) {
      pushError("asset_required", "Asset is required.");
    } else if (context.allowedAssets && !context.allowedAssets.includes(line.asset)) {
      pushError("asset_not_allowed", `Asset ${line.asset} is not in the allowlist.`);
    } else if (line.asset !== "native" && !line.asset.startsWith("C")) {
      pushError("invalid_asset", `Asset ${line.asset} is not "native" or a contract id.`);
    }

    if (line.ratePerSecond <= 0n) {
      pushError("invalid_rate", "Rate must be a positive integer (smallest units per second).");
    }
    if (line.durationSeconds <= 0n) {
      pushError("invalid_duration", "Duration must be positive.");
    } else if (line.durationSeconds > BigInt(MAX_DURATION_SECONDS)) {
      pushError("duration_too_long", `Duration exceeds ${MAX_DURATION_SECONDS} seconds.`);
    }
    if (line.ratePerSecond > 0n && line.durationSeconds > 0n) {
      const expected = line.ratePerSecond * line.durationSeconds;
      if (expected !== line.amount) {
        pushError("amount_mismatch", "Amount must equal rate × duration in smallest units.");
      }
      if (expected > I128_MAX) {
        pushError("amount_overflow", "Amount exceeds the i128 deposit limit.");
      }
    }

    const policy = context.policyByAsset?.[line.asset] ?? context.policy ?? null;
    if (policy && line.durationSeconds > 0n) {
      if (policy.minDuration > 0 && line.durationSeconds < BigInt(policy.minDuration)) {
        pushError("policy_duration_low", `Duration is below the policy minimum (${policy.minDuration}s).`);
      }
      if (policy.maxDuration > 0 && line.durationSeconds > BigInt(policy.maxDuration)) {
        pushError("policy_duration_high", `Duration exceeds the policy maximum (${policy.maxDuration}s).`);
      }
    }
    if (line.amount > 0n && line.durationSeconds > 0n) {
      // Reuses the shared deposit/policy/u128 rules from stream-validation.ts.
      const depositIssue = validateDeposit(line.amount.toString(), line.durationSeconds, {
        locale: "en",
        t: validationFormatter,
        policy,
        decimals: 0,
        formatToken: (raw) => raw.toString(),
      });
      if (depositIssue) {
        pushError(
          depositIssue.message === "form.amountNegative"
            ? "invalid_amount"
            : depositIssue.message === "form.depositTooSmallForDuration"
              ? "deposit_too_small"
              : depositIssue.message === "form.depositTooLarge"
                ? "amount_overflow"
                : "policy_bounds",
          `Line ${line.id}: ${depositIssue.message}`,
        );
      }
    }

    if ((recipientAmountCounts.get(duplicateKey(line)) ?? 0) > 1) {
      // Warning, not block: split payments to one recipient are legitimate.
      lineIssues.push({
        severity: "warning",
        code: "duplicate_recipient_amount",
        message: `Recipient ${line.recipient} appears more than once with the same amount (${line.amount.toString()}); confirm this is an intentional split.`,
      });
    }

    lines.push({
      lineId: line.id,
      valid: !lineIssues.some((issue) => issue.severity === "error"),
      issues: lineIssues,
    });
  }

  const totals = totalsByAsset(run.lines);
  for (const total of totals) {
    const balance = context.balanceByAsset?.[total.asset];
    if (balance !== undefined && total.amount > balance) {
      issues.push({
        severity: "error",
        code: "insufficient_balance",
        message: `Total ${total.amount.toString()} ${total.asset} exceeds sender balance ${balance.toString()}.`,
      });
    }
    const allowance = context.allowanceByAsset?.[total.asset];
    if (allowance !== undefined && total.amount > allowance) {
      issues.push({
        severity: "error",
        code: "insufficient_allowance",
        message: `Total ${total.amount.toString()} ${total.asset} exceeds sender allowance ${allowance.toString()}.`,
      });
    }
  }

  const allIssues = [...issues, ...lines.flatMap((line) => line.issues)];
  const errorCount = allIssues.filter((issue) => issue.severity === "error").length;
  const warningCount = allIssues.filter((issue) => issue.severity === "warning").length;

  return {
    runId: run.id,
    contentHash: payrollRunContentHash(run),
    checkedAt: now,
    valid: errorCount === 0,
    errorCount,
    warningCount,
    totals,
    lines,
    issues,
  };
}

// ---------------------------------------------------------------------------
// Execution: conflict-safe claim + chunking + idempotent resume
// ---------------------------------------------------------------------------

export interface ClaimExecutionOptions {
  token?: string;
  now: number;
  leaseTtlMs?: number;
  expectedRevision?: number;
}

export interface ExecutionClaim {
  run: PayrollRun;
  token: string;
}

function randomToken(now: number): string {
  const cryptoObj = globalThis.crypto as Crypto | undefined;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }
  return `claim-${now}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Claims execution of a run. Only an approved run (or a partially failed run
 * being resumed/retried, or a stale executing run) can be claimed.
 *
 * Lease rules:
 *  - A live lease blocks ALL other claims, including a resume that presents
 *    the same token. There is no no-op "already mine" success path: every
 *    claim writes a new revision (a fencing epoch), so two concurrent claims
 *    from the same snapshot cannot both proceed. The loser gets `conflict`.
 *  - While executing, the executor renews the lease on every persisted line
 *    outcome (heartbeat). An active run therefore never expires its lease.
 *  - A stale lease (crashed operator, no heartbeat for `leaseTtlMs`) may be
 *    taken over. The takeover bumps the revision, so the old executor's next
 *    compare-and-set write fails and it cannot submit further lines.
 */
export function claimPayrollExecution(
  run: PayrollRun,
  options: ClaimExecutionOptions,
): RunResult<ExecutionClaim> {
  const now = options.now;
  const leaseTtlMs = Math.max(1, options.leaseTtlMs ?? DEFAULT_EXECUTION_LEASE_MS);
  if (options.expectedRevision !== undefined && run.revision !== options.expectedRevision) {
    return fail(
      "conflict",
      `Run ${run.id} changed (expected revision ${options.expectedRevision}, found ${run.revision}).`,
    );
  }
  if (run.state === "executing") {
    const lastHeartbeat = run.executionStartedAt ?? 0;
    const liveLease = now - lastHeartbeat < leaseTtlMs;
    if (liveLease) {
      return fail(
        "conflict",
        `Run ${run.id} is already being executed under a live lease. Resume after the lease expires.`,
      );
    }
    // Stale lease: take over with a fresh revision below.
  } else if (run.state !== "approved" && run.state !== "partially_failed") {
    return fail("invalid_state", `Run ${run.id} cannot execute from state ${run.state}.`);
  }
  if (
    (run.state === "approved" || run.state === "partially_failed") &&
    !validationIsCurrent(run)
  ) {
    return fail("validation_required", "Run approval is stale: content changed after validation.");
  }
  const token = options.token ?? randomToken(now);
  return {
    ok: true,
    value: {
      token,
      run: {
        ...run,
        state: "executing",
        executionToken: token,
        executionStartedAt: now,
        haltReason: undefined,
        revision: run.revision + 1,
        updatedAt: now,
      },
    },
  };
}

export interface ExecutionChunkLimits {
  maxLines?: number;
  maxAmountPerAsset?: bigint;
}

/**
 * Splits pending lines into submission chunks bounded by line count
 * (transaction size) and per-asset total deposit (footprint proxy).
 */
export function chunkLines(
  lines: PayrollRunLine[],
  limits: ExecutionChunkLimits = {},
): PayrollRunLine[][] {
  const maxLines = Math.max(1, limits.maxLines ?? DEFAULT_CHUNK_SIZE);
  const maxAmount = limits.maxAmountPerAsset;
  const chunks: PayrollRunLine[][] = [];
  let current: PayrollRunLine[] = [];
  let perAsset = new Map<string, bigint>();

  for (const line of lines) {
    const used = perAsset.get(line.asset) ?? 0n;
    const overAmount =
      maxAmount !== undefined && current.length > 0 && used + line.amount > maxAmount;
    if (current.length >= maxLines || overAmount) {
      chunks.push(current);
      current = [];
      perAsset = new Map();
    }
    current.push(line);
    perAsset.set(line.asset, (perAsset.get(line.asset) ?? 0n) + line.amount);
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export interface SubmittedLine {
  streamId: string;
  txHash?: string;
}

export interface PayrollChainAdapter {
  /**
   * Reconciles a line against the chain by idempotency key. Returns the
   * existing stream when a previous submission succeeded, else null.
   */
  lookupByIdempotencyKey(
    key: string,
    line?: PayrollRunLine,
  ): Promise<SubmittedLine | null> | SubmittedLine | null;
  /** Submits one line. Must itself be idempotent on `idempotencyKey`. */
  submitLine(input: {
    runId: string;
    line: PayrollRunLine;
    idempotencyKey: string;
  }): Promise<SubmittedLine>;
  /** Optional live balance/allowance checks before each chunk. */
  getBalance?(asset: string): Promise<bigint> | bigint;
  getAllowance?(asset: string): Promise<bigint> | bigint;
}

export interface PayrollExecutionProgress {
  runId: string;
  completed: number;
  total: number;
  failed: number;
  pending: number;
  chunkIndex: number;
  chunkCount: number;
  lineId?: string;
  status: LineOutcomeStatus;
}

export interface ExecutePayrollRunOptions {
  run: PayrollRun;
  adapter: PayrollChainAdapter;
  token?: string;
  now?: () => number;
  leaseTtlMs?: number;
  chunkSize?: number;
  maxChunkAmount?: bigint;
  /** Reset failed lines to pending first (retry-failed-only action). */
  retryFailed?: boolean;
  /**
   * Persists `next` when the stored run still has `expectedRevision`.
   * Returns false (or throws) on a conflict. Called after the claim and after
   * every line, so a crash leaves a resumable record.
   */
  persist?: (next: PayrollRun, expectedRevision: number) => boolean | void | Promise<boolean | void>;
  onProgress?: (progress: PayrollExecutionProgress) => void;
}

export interface ExecutePayrollRunResult {
  run: PayrollRun;
  claimed: boolean;
  error?: RunErrorCode;
  message?: string;
}

function isFundingError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /insufficient|balance|allowance|DepositTransferFailed|#26/i.test(text);
}

/** Retry-failed-only: resets failed lines to pending; succeeded lines untouched. */
export function retryFailedLines(run: PayrollRun, now: number = Date.now()): RunResult<PayrollRun> {
  if (run.state !== "partially_failed" && run.state !== "executing") {
    return fail("invalid_state", `Cannot retry failed lines in state ${run.state}.`);
  }
  const outcomes: Record<string, PayrollLineOutcome> = {};
  for (const line of run.lines) {
    const outcome = run.outcomes[line.id] ?? {
      idempotencyKey: lineIdempotencyKey(run.id, line),
      status: "pending" as const,
      attempts: 0,
    };
    outcomes[line.id] =
      outcome.status === "failed"
        ? {
            idempotencyKey: outcome.idempotencyKey,
            status: "pending",
            attempts: outcome.attempts,
            updatedAt: now,
          }
        : outcome;
  }
  return {
    ok: true,
    value: {
      ...run,
      outcomes,
      haltReason: undefined,
      revision: run.revision + 1,
      updatedAt: now,
    },
  };
}

export function summarizeRun(run: PayrollRun): {
  total: number;
  succeeded: number;
  failed: number;
  pending: number;
  submitting: number;
} {
  let succeeded = 0;
  let failed = 0;
  let pending = 0;
  let submitting = 0;
  for (const line of run.lines) {
    const status = run.outcomes[line.id]?.status ?? "pending";
    if (status === "succeeded") succeeded += 1;
    else if (status === "failed") failed += 1;
    else if (status === "submitting") submitting += 1;
    else pending += 1;
  }
  return { total: run.lines.length, succeeded, failed, pending, submitting };
}

/**
 * Executes (or resumes) a run in bounded chunks.
 *
 * Guarantees:
 *  - cannot start before validation + approval (enforced by the state machine);
 *  - succeeded lines are never resubmitted;
 *  - before submitting, every line is reconciled by its idempotency key, so a
 *    crashed/lost-response submission is adopted instead of recreated;
 *  - if sender balance/allowance is short before a chunk, execution halts
 *    cleanly with the remaining lines pending (no half-signed submissions);
 *  - each line outcome is persisted as it happens, so resume skips completed
 *    lines.
 */
export async function executePayrollRun(
  options: ExecutePayrollRunOptions,
): Promise<ExecutePayrollRunResult> {
  const clock = options.now ?? Date.now;
  const leaseTtlMs = options.leaseTtlMs ?? DEFAULT_EXECUTION_LEASE_MS;
  let run = options.run;
  let claimed = false;

  const save = async (next: PayrollRun, expectedRevision: number): Promise<boolean> => {
    if (!options.persist) return true;
    const result = await options.persist(next, expectedRevision);
    return result !== false;
  };

  // Claim before any reset: a live lease held by another operator must block
  // retry-failed preparation too, otherwise it would mutate the run underneath
  // the active executor.
  const claim = claimPayrollExecution(run, {
    token: options.token,
    now: clock(),
    leaseTtlMs,
    expectedRevision: run.revision,
  });
  if (!claim.ok) {
    return { run, claimed: false, error: claim.error, message: claim.message };
  }
  let claimedRun = claim.value.run;
  if (options.retryFailed) {
    // Retry-failed-only: reset failed lines to pending in the SAME claim write
    // so the reset and lease acquisition are one compare-and-set step.
    const reset = retryFailedLines(claimedRun, clock());
    if (!reset.ok) {
      return { run, claimed: false, error: reset.error, message: reset.message };
    }
    claimedRun = {
      ...reset.value,
      executionToken: claim.value.token,
      executionStartedAt: claimedRun.executionStartedAt,
      revision: claimedRun.revision + 1,
    };
  }
  if (!(await save(claimedRun, run.revision))) {
    return {
      run: options.run,
      claimed: false,
      error: "conflict",
      message: `Run ${claimedRun.id} was claimed by another operator.`,
    };
  }
  run = claimedRun;
  claimed = true;

  const total = run.lines.length;
  const emit = (chunkIndex: number, chunkCount: number, line?: PayrollRunLine) => {
    const summary = summarizeRun(run);
    options.onProgress?.({
      runId: run.id,
      completed: summary.succeeded + summary.failed,
      total,
      failed: summary.failed,
      pending: summary.pending,
      chunkIndex,
      chunkCount,
      ...(line ? { lineId: line.id } : {}),
      status: line ? (run.outcomes[line.id]?.status ?? "pending") : "pending",
    });
  };

  const pendingLines = () =>
    run.lines.filter((line) => {
      const status = run.outcomes[line.id]?.status ?? "pending";
      // Reconcile stale "submitting" rows; retry failed only when reset above.
      return status === "pending" || status === "submitting";
    });

  const writeOutcome = async (lineId: string, outcome: PayrollLineOutcome, now: number) => {
    const next: PayrollRun = {
      ...run,
      outcomes: { ...run.outcomes, [lineId]: outcome },
      // Heartbeat: renew the execution lease on every persisted outcome so an
      // active operator keeps ownership while a crashed one expires.
      executionStartedAt: now,
      revision: run.revision + 1,
      updatedAt: now,
    };
    if (!(await save(next, run.revision))) {
      throw new Error("CONFLICT");
    }
    run = next;
  };

  const halt = async (reason: string, now: number): Promise<ExecutePayrollRunResult> => {
    const stopped = transitionPayrollRun({ ...run, haltReason: reason }, "partially_failed", {
      now,
    });
    if (!stopped.ok) {
      return { run, claimed, error: stopped.error, message: stopped.message };
    }
    const next: PayrollRun = { ...stopped.value, haltReason: reason };
    if (!(await save(next, run.revision))) {
      return {
        run,
        claimed,
        error: "conflict",
        message: `Run ${run.id} was changed by another operator while halting.`,
      };
    }
    run = next;
    return { run, claimed };
  };

  let chunkIndex = 0;
  try {
    while (true) {
      const lines = pendingLines();
      if (lines.length === 0) break;
      const chunks = chunkLines(lines, {
        maxLines: options.chunkSize,
        maxAmountPerAsset: options.maxChunkAmount,
      });
      const chunk = chunks[0];
      const chunkCount = chunks.length;

      // Funding pre-check: halt before signing anything in this chunk.
      const required = new Map<string, bigint>();
      for (const line of chunk) {
        required.set(line.asset, (required.get(line.asset) ?? 0n) + line.amount);
      }
      for (const [asset, amount] of required) {
        if (options.adapter.getBalance) {
          const balance = await options.adapter.getBalance(asset);
          if (balance < amount) {
            return halt(
              `insufficient_balance:${asset}: need ${amount.toString()}, have ${balance.toString()}`,
              clock(),
            );
          }
        }
        if (options.adapter.getAllowance) {
          const allowance = await options.adapter.getAllowance(asset);
          if (allowance < amount) {
            return halt(
              `insufficient_allowance:${asset}: need ${amount.toString()}, have ${allowance.toString()}`,
              clock(),
            );
          }
        }
      }

      for (const line of chunk) {
        const now = clock();
        const existingOutcome = run.outcomes[line.id] ?? {
          idempotencyKey: lineIdempotencyKey(run.id, line),
          status: "pending" as const,
          attempts: 0,
        };
        const key = existingOutcome.idempotencyKey;

        // Resume safety: skip lines already known to be complete.
        if (existingOutcome.status === "succeeded") continue;

        // Reconcile before any submission (lost response / crash recovery).
        const found = await options.adapter.lookupByIdempotencyKey(key, line);
        if (found) {
          await writeOutcome(
            line.id,
            {
              idempotencyKey: key,
              status: "succeeded",
              streamId: found.streamId,
              ...(found.txHash ? { txHash: found.txHash } : {}),
              attempts: existingOutcome.attempts,
              updatedAt: now,
            },
            now,
          );
          emit(chunkIndex, chunkCount, line);
          continue;
        }

        // Record "submitting" before the call: a crash after this point is
        // reconciled by the idempotency lookup on resume, never re-submitted.
        await writeOutcome(
          line.id,
          {
            idempotencyKey: key,
            status: "submitting",
            attempts: existingOutcome.attempts + 1,
            updatedAt: now,
          },
          now,
        );

        try {
          const submitted = await options.adapter.submitLine({
            runId: run.id,
            line,
            idempotencyKey: key,
          });
          await writeOutcome(
            line.id,
            {
              idempotencyKey: key,
              status: "succeeded",
              streamId: submitted.streamId,
              ...(submitted.txHash ? { txHash: submitted.txHash } : {}),
              attempts: existingOutcome.attempts + 1,
              updatedAt: clock(),
            },
            clock(),
          );
          emit(chunkIndex, chunkCount, line);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await writeOutcome(
            line.id,
            {
              idempotencyKey: key,
              status: "failed",
              error: message,
              attempts: existingOutcome.attempts + 1,
              updatedAt: clock(),
            },
            clock(),
          );
          emit(chunkIndex, chunkCount, line);
          if (isFundingError(error)) {
            return halt(
              `insufficient_funds:${line.asset}: ${message}`,
              clock(),
            );
          }
        }
      }
      chunkIndex += 1;
    }
  } catch (error) {
    if (error instanceof Error && error.message === "CONFLICT") {
      return {
        run,
        claimed,
        error: "conflict",
        message: `Run ${run.id} was changed by another operator during execution.`,
      };
    }
    throw error;
  }

  const finalState: PayrollRunState = allOutcomesSucceeded(run) ? "completed" : "partially_failed";
  const finished = transitionPayrollRun(run, finalState, { now: clock() });
  if (!finished.ok) {
    return { run, claimed, error: finished.error, message: finished.message };
  }
  if (!(await save(finished.value, run.revision))) {
    return {
      run,
      claimed,
      error: "conflict",
      message: `Run ${run.id} was changed by another operator before finishing.`,
    };
  }
  run = finished.value;
  emit(chunkIndex, chunkIndex);
  return { run, claimed };
}

// ---------------------------------------------------------------------------
// Run report (CSV / JSON) — totals per asset in smallest units
// ---------------------------------------------------------------------------

export interface PayrollRunReportLine {
  lineId: string;
  recipient: string;
  asset: string;
  department: string | null;
  ratePerSecond: string;
  durationSeconds: string;
  amount: string;
  idempotencyKey: string;
  status: LineOutcomeStatus;
  streamId: string | null;
  txHash: string | null;
  error: string | null;
}

export interface PayrollRunReport {
  schemaVersion: string;
  runId: string;
  name: string;
  periodStart: string;
  periodEnd: string;
  state: PayrollRunState;
  creator: string;
  generatedAt: string;
  summary: ReturnType<typeof summarizeRun>;
  totals: { asset: string; amount: string; lineCount: number }[];
  lines: PayrollRunReportLine[];
}

export function buildPayrollRunReport(
  run: PayrollRun,
  generatedAt: string = new Date().toISOString(),
): PayrollRunReport {
  return {
    schemaVersion: PAYROLL_RUN_REPORT_SCHEMA_VERSION,
    runId: run.id,
    name: run.name,
    periodStart: run.periodStart,
    periodEnd: run.periodEnd,
    state: run.state,
    creator: run.creator,
    generatedAt,
    summary: summarizeRun(run),
    totals: totalsByAsset(run.lines).map((total) => ({
      asset: total.asset,
      amount: total.amount.toString(),
      lineCount: total.lineCount,
    })),
    lines: run.lines.map((line) => {
      const outcome = run.outcomes[line.id] ?? {
        idempotencyKey: lineIdempotencyKey(run.id, line),
        status: "pending" as const,
        attempts: 0,
      };
      return {
        lineId: line.id,
        recipient: line.recipient,
        asset: line.asset,
        department: line.department ?? null,
        ratePerSecond: line.ratePerSecond.toString(),
        durationSeconds: line.durationSeconds.toString(),
        amount: line.amount.toString(),
        idempotencyKey: outcome.idempotencyKey,
        status: outcome.status,
        streamId: outcome.streamId ?? null,
        txHash: outcome.txHash ?? null,
        error: outcome.error ?? null,
      };
    }),
  };
}

export function serializePayrollRunReportJson(report: PayrollRunReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

const REPORT_CSV_COLUMNS = [
  "run_id",
  "line_id",
  "recipient",
  "asset",
  "department",
  "rate_per_second",
  "duration_seconds",
  "amount",
  "idempotency_key",
  "status",
  "stream_id",
  "tx_hash",
  "error",
] as const;

function csvCell(value: string | null): string {
  const text = value ?? "";
  if (text.includes(",") || text.includes('"') || text.includes("\n")) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function serializePayrollRunReportCsv(report: PayrollRunReport): string {
  const rows: string[] = [REPORT_CSV_COLUMNS.join(",")];
  for (const line of report.lines) {
    rows.push(
      [
        report.runId,
        line.lineId,
        line.recipient,
        line.asset,
        line.department,
        line.ratePerSecond,
        line.durationSeconds,
        line.amount,
        line.idempotencyKey,
        line.status,
        line.streamId,
        line.txHash,
        line.error,
      ]
        .map(csvCell)
        .join(","),
    );
  }
  for (const total of report.totals) {
    rows.push(
      [
        report.runId,
        "__TOTAL__",
        "",
        total.asset,
        "",
        "",
        "",
        total.amount,
        "",
        "",
        "",
        "",
        "",
      ]
        .map(csvCell)
        .join(","),
    );
  }
  return `${rows.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Serialisation (bigint as decimal strings, used by the storage adapter)
// ---------------------------------------------------------------------------

export function serializePayrollRun(run: PayrollRun): Record<string, unknown> {
  return {
    ...run,
    lines: run.lines.map((line) => ({
      ...line,
      ratePerSecond: line.ratePerSecond.toString(),
      durationSeconds: line.durationSeconds.toString(),
      amount: line.amount.toString(),
    })),
    outcomes: run.outcomes,
    validation: run.validation
      ? {
          ...run.validation,
          totals: run.validation.totals.map((total) => ({
            ...total,
            amount: total.amount.toString(),
          })),
        }
      : undefined,
  };
}

export function deserializePayrollRun(raw: Record<string, unknown>): PayrollRun {
  const lines = ((raw.lines as Record<string, unknown>[]) ?? []).map((line) => ({
    id: String(line.id),
    recipient: String(line.recipient),
    asset: String(line.asset),
    ratePerSecond: BigInt(String(line.ratePerSecond)),
    durationSeconds: BigInt(String(line.durationSeconds)),
    amount: BigInt(String(line.amount)),
    ...(line.department !== undefined ? { department: String(line.department) } : {}),
    ...(line.label !== undefined ? { label: String(line.label) } : {}),
  }));
  const rawValidation = raw.validation as Record<string, unknown> | undefined;
  const validation = rawValidation
    ? {
        ...(rawValidation as unknown as PayrollValidationReport),
        totals: ((rawValidation.totals as Record<string, unknown>[]) ?? []).map((total) => ({
          asset: String(total.asset),
          amount: BigInt(String(total.amount)),
          lineCount: Number(total.lineCount),
        })),
      }
    : undefined;
  return {
    id: String(raw.id),
    name: String(raw.name),
    periodStart: String(raw.periodStart),
    periodEnd: String(raw.periodEnd),
    creator: String(raw.creator),
    lines,
    outcomes: (raw.outcomes as Record<string, PayrollLineOutcome>) ?? {},
    state: raw.state as PayrollRunState,
    revision: Number(raw.revision),
    createdAt: Number(raw.createdAt),
    updatedAt: Number(raw.updatedAt),
    ...(validation ? { validation } : {}),
    ...(raw.approvedAt !== undefined ? { approvedAt: Number(raw.approvedAt) } : {}),
    ...(raw.approvedBy !== undefined ? { approvedBy: String(raw.approvedBy) } : {}),
    ...(raw.executionToken !== undefined ? { executionToken: String(raw.executionToken) } : {}),
    ...(raw.executionStartedAt !== undefined
      ? { executionStartedAt: Number(raw.executionStartedAt) }
      : {}),
    ...(raw.haltReason !== undefined ? { haltReason: String(raw.haltReason) } : {}),
  };
}
