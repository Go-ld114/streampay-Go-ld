# Payroll runs (issue #779)

A payroll run is a reviewed, executable, resumable unit of work. The
implementation is off-chain only (`frontend/lib/payroll/run.ts`,
`run-store.ts`, `components/PayrollRunDetail.tsx`); execution composes the
existing stream creation entry points and does not change any contract.

## Lifecycle

```text
draft -> validated -> approved -> executing -> completed
                                      \-------> partially_failed -> executing
```

Transitions are guarded by `transitionPayrollRun`:

- `draft -> validated` needs a passing validation report for the current run
  content (content hash).
- `validated -> approved` needs the same current report.
- `approved -> executing` only happens through `claimPayrollExecution`, which
  takes an optimistic lease (`executionToken` + `executionStartedAt`).
- `executing -> completed` requires every line to be `succeeded`.
- Anything else goes to `partially_failed`, with remaining lines `pending` or
  `failed` and an optional `haltReason`.

Edit after validation or approval moves the run back to `draft` and clears
approval. The validation report is bound to a SHA-256 content hash, so stale
approvals can never unlock changed lines.

## Validation

`validatePayrollRun` returns a line-level report plus per-asset totals:

- address validity and deposit/policy bounds reuse
  `frontend/lib/stream-validation.ts`;
- CSV import (`parsePayrollCsv`) delegates `address,rate,duration` rows to
  `parseBatchCsv` in `frontend/lib/batch.ts`;
- asset allowlist, policy bounds per asset, positive rate/duration, i128 cap;
- totals per asset against sender balance and allowance when supplied;
- duplicate recipient + asset + amount is a **warning** (split payments are
  legitimate); a duplicate line id or a duplicate line identity is a **blocking
  error**. The report carries both counts.

Amounts are `bigint` smallest units throughout. Totals in the report and in
CSV/JSON exports are the bigint sum of line amounts per asset; they are never
cross-asset summed and never converted to a JS `number`.

## Execution, chunking, idempotency and resume

- **Chunking.** Pending lines are split by `chunkLines` into chunks bounded by
  line count (default `MAX_BATCH = 25`, transaction size proxy) and an optional
  per-asset deposit cap (footprint proxy). Progress is reported per line and
  per chunk, so 500+ line runs stay bounded and responsive.
- **Idempotency key.** `lineIdempotencyKey(runId, line)` is a SHA-256 over the
  run id and the line identity (id + recipient + asset + rate + duration +
  amount + department + label).
- **No double pay.** Before submitting any line the executor calls
  `adapter.lookupByIdempotencyKey`. A line that succeeded on-chain but whose
  response was lost is adopted (stream id / tx hash recorded) instead of
  recreated. Lines are marked `submitting` before the call and persisted
  after, so a hard crash resumes from the exact point.
- **Resume.** Succeeded lines are skipped. Pending and stale `submitting` lines
  are reconciled then submitted. Failed lines are retried only by the explicit
  retry-failed action (`retryFailedLines` / `retryFailed: true`), which resets
  failed lines to pending and never touches succeeded lines.
- **Balance drop.** Before each chunk the executor checks sender balance and
  allowance (when the adapter supplies them). If either is short, execution
  halts before signing anything in that chunk: remaining lines stay pending,
  the run becomes `partially_failed` with `haltReason`, and a later resume
  continues cleanly.
- **Two operators.** Persistence writes are compare-and-set on `revision`.
  `claimPayrollExecution` refuses a live lease held by another token, and
  `saveIfRevision` refuses a stale snapshot. Two operators opening the same
  run cannot both execute it; the loser gets a `conflict` result.

## Persistence choice and privacy

Runs persist in browser `localStorage` by default (`createLocalPayrollRunStore`,
key `streampay:<network>:payrollRuns:v1`).

- **Why frontend storage:** the run holds employee addresses, departments and
  salaries. Keeping it in the operator's browser means no server or indexer
  stores tenant payroll data. This matches the existing payroll approval store
  pattern.
- **Trade-off:** two operators on different browsers do not share runs. If an
  organisation needs shared runs, implement `RunStoreBackend` on the indexer
  (conditional update on `revision`) and keep the same executor. That exposes
  addresses and amounts to the indexer, so it needs tenant isolation, access
  control, and a retention policy.
- Reports exported by the operator contain addresses and amounts by design;
  treat the CSV/JSON as sensitive payroll data.

## UI

`PayrollRunDetail` renders per-line status (`succeeded`, `failed`, `pending`,
`submitting`), per-asset totals, the retry-failed-only action (shown only in
`partially_failed` with failed lines), and CSV/JSON export buttons.
