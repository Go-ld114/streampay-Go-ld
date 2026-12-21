"use client";

import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n/provider";
import { APP_NETWORK_LABEL } from "@/lib/network";
import { PayrollRunDetail } from "@/components/PayrollRunDetail";
import { createPayrollChainAdapter } from "@/lib/payroll/chain-adapter";
import { createLocalPayrollRunStore } from "@/lib/payroll/run-store";
import {
  createPayrollRun,
  executePayrollRun,
  parsePayrollCsv,
  summarizeRun,
  transitionPayrollRun,
  validateAndRecord,
  type PayrollRun,
  type PayrollExecutionProgress,
} from "@/lib/payroll/run";
import type { TxSigner } from "@/lib/stellar";

async function withRunLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
  const locks =
    typeof navigator !== "undefined"
      ? (navigator as Navigator & { locks?: LockManager }).locks
      : undefined;
  if (locks && typeof locks.request === "function") {
    return locks.request(`streampay-payroll-run:${runId}`, fn);
  }
  return fn();
}

/**
 * Real-app wiring for the payroll run lifecycle (issue #779): create a draft
 * from CSV (reusing the batch parser), validate, approve, execute/resume
 * through the real chain adapter, retry failed lines only, and export reports.
 *
 * Runs and the adapter's idempotency journal stay in this browser's
 * localStorage, scoped by network. Execution requires the connected wallet;
 * the page never submits implicitly — only an explicit Execute/Resume click
 * signs transactions.
 */
export default function PayrollRunsPanel({
  address,
  signTransaction,
}: {
  address?: string | null;
  signTransaction?: TxSigner;
}) {
  const t = useT();
  const [store] = useState(() =>
    createLocalPayrollRunStore(undefined, APP_NETWORK_LABEL),
  );
  const [runs, setRuns] = useState<PayrollRun[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [name, setName] = useState("");
  const [periodStart, setPeriodStart] = useState("");
  const [periodEnd, setPeriodEnd] = useState("");
  const [csv, setCsv] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<PayrollExecutionProgress | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      const loaded = store.list();
      setRuns(loaded);
      setSelectedId((current) =>
        loaded.some((run) => run.id === current)
          ? current
          : (loaded[0]?.id ?? ""),
      );
    }, 0);
    return () => window.clearTimeout(timer);
  }, [store]);

  const selected = runs.find((run) => run.id === selectedId) ?? null;
  const summary = selected ? summarizeRun(selected) : null;

  function refresh(select?: PayrollRun) {
    const loaded = store.list();
    setRuns(loaded);
    if (select) {
      setSelectedId(select.id);
    } else {
      setSelectedId((current) =>
        loaded.some((run) => run.id === current)
          ? current
          : (loaded[0]?.id ?? ""),
      );
    }
  }

  function saveRun(run: PayrollRun, expectedRevision: number): boolean {
    const saved = store.saveIfRevision(run, expectedRevision);
    if (saved) refresh(run);
    return saved;
  }

  function createDraft(event: React.FormEvent) {
    event.preventDefault();
    setMessage("");
    if (!address) {
      setMessage(t("payrollRuns.walletRequired"));
      return;
    }
    let lines;
    try {
      lines = parsePayrollCsv(csv);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
      return;
    }
    if (lines.length === 0) {
      setMessage("Enter at least one payroll CSV row.");
      return;
    }
    const run = createPayrollRun({
      name: name.trim() || "Payroll run",
      periodStart: periodStart.trim(),
      periodEnd: periodEnd.trim(),
      creator: address,
      lines,
    });
    if (!store.saveIfRevision(run, 0)) {
      setMessage("Could not save the draft; reload runs and try again.");
      return;
    }
    refresh(run);
    setCsv("");
    setMessage(`Draft run ${run.id} created.`);
  }

  function validateSelected() {
    if (!selected) return;
    setMessage("");
    const result = validateAndRecord(selected, {}, Date.now());
    if (!result.ok) {
      setMessage(result.message);
      return;
    }
    if (!saveRun(result.value.run, selected.revision)) {
      setMessage(`Run ${selected.id} was changed by another operator. Reload and try again.`);
      return;
    }
    const report = result.value.report;
    setMessage(
      report.valid
        ? `Run ${selected.id} validated.`
        : `Validation failed with ${report.errorCount} error(s).`,
    );
  }

  function approveSelected() {
    if (!selected) return;
    setMessage("");
    const result = transitionPayrollRun(selected, "approved", {
      expectedRevision: selected.revision,
      actor: address ?? selected.creator,
      now: Date.now(),
    });
    if (!result.ok) {
      setMessage(result.message);
      return;
    }
    if (!saveRun(result.value, selected.revision)) {
      setMessage(`Run ${selected.id} was changed by another operator. Reload and try again.`);
      return;
    }
    setMessage(`Run ${selected.id} approved.`);
  }

  async function runExecution(retryFailed: boolean) {
    if (!selected) return;
    if (!address || !signTransaction) {
      setMessage(t("payrollRuns.walletRequired"));
      return;
    }
    setBusy(true);
    setMessage("");
    setProgress(null);
    try {
      const adapter = createPayrollChainAdapter({
        sender: address,
        signer: signTransaction,
        networkLabel: APP_NETWORK_LABEL,
      });
      const result = await withRunLock(selected.id, () =>
        executePayrollRun({
          run: selected,
          adapter,
          retryFailed,
          persist: (next, expectedRevision) =>
            store.saveIfRevision(next, expectedRevision),
          onProgress: (next) => setProgress(next),
        }),
      );
      refresh(result.run);
      if (result.error) {
        setMessage(result.message ?? result.error);
      } else {
        setMessage(`Run ${result.run.id} is now ${result.run.state}.`);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
      refresh(selected);
    } finally {
      setBusy(false);
      setProgress(null);
    }
  }

  function reloadRuns() {
    const loaded = store.list();
    setRuns(loaded);
    setSelectedId((current) =>
      loaded.some((run) => run.id === current)
        ? current
        : (loaded[0]?.id ?? ""),
    );
    setMessage(`Loaded ${loaded.length} payroll run(s).`);
  }

  return (
    <section className="card" aria-labelledby="payroll-runs-heading">
      <h2 id="payroll-runs-heading">{t("payrollRuns.title")}</h2>
      <p className="muted">{t("payrollRuns.intro")}</p>

      {address ? (
        <form onSubmit={createDraft}>
          <label htmlFor="payroll-run-name">{t("payrollRuns.name")}</label>
          <input
            id="payroll-run-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            autoComplete="off"
          />
          <div className="row">
            <div>
              <label htmlFor="payroll-run-start">{t("payrollRuns.periodStart")}</label>
              <input
                id="payroll-run-start"
                value={periodStart}
                placeholder="2026-12-01"
                onChange={(event) => setPeriodStart(event.target.value)}
                autoComplete="off"
              />
            </div>
            <div>
              <label htmlFor="payroll-run-end">{t("payrollRuns.periodEnd")}</label>
              <input
                id="payroll-run-end"
                value={periodEnd}
                placeholder="2026-12-31"
                onChange={(event) => setPeriodEnd(event.target.value)}
                autoComplete="off"
              />
            </div>
          </div>
          <label htmlFor="payroll-run-csv">{t("payrollRuns.csv")}</label>
          <p className="muted">{t("payrollRuns.csvHint")}</p>
          <textarea
            id="payroll-run-csv"
            rows={5}
            value={csv}
            onChange={(event) => setCsv(event.target.value)}
            autoComplete="off"
          />
          <button type="submit" disabled={busy}>
            {t("payrollRuns.createDraft")}
          </button>
        </form>
      ) : (
        <p className="muted">{t("payrollRuns.walletRequired")}</p>
      )}

      <div className="row">
        <label htmlFor="payroll-run-select">{t("payrollRuns.selectLabel")}</label>
        <select
          id="payroll-run-select"
          value={selectedId}
          onChange={(event) => setSelectedId(event.target.value)}
        >
          {runs.length === 0 && <option value="">{t("payrollRuns.noRuns")}</option>}
          {runs.map((run) => (
            <option key={run.id} value={run.id}>
              {`${run.name} · ${run.state}`}
            </option>
          ))}
        </select>
        <button type="button" onClick={reloadRuns} disabled={busy}>
          {t("payrollRuns.reload")}
        </button>
      </div>

      {!selected ? (
        <p className="muted">{t("payrollRuns.selectRun")}</p>
      ) : (
        <>
          <div className="row">
            {(selected.state === "draft" || selected.state === "validated") && (
              <button type="button" disabled={busy} onClick={validateSelected}>
                {t("payrollRuns.validate")}
              </button>
            )}
            {selected.state === "validated" && (
              <button type="button" disabled={busy} onClick={approveSelected}>
                {t("payrollRuns.approve")}
              </button>
            )}
            {selected.state === "approved" && (
              <button type="button" disabled={busy} onClick={() => void runExecution(false)}>
                {t("payrollRuns.execute")}
              </button>
            )}
            {selected.state === "executing" && (
              <button type="button" disabled={busy} onClick={() => void runExecution(false)}>
                {t("payrollRuns.resume")}
              </button>
            )}
            {selected.state === "partially_failed" && summary && (
              <button
                type="button"
                disabled={busy}
                onClick={() => void runExecution(summary.failed > 0)}
              >
                {summary.failed > 0 ? t("payrollRuns.retryFailed") : t("payrollRuns.resume")}
              </button>
            )}
            {busy && <span>{t("payrollRuns.busy")}</span>}
          </div>

          {progress && (
            <p aria-live="polite">
              {`${progress.completed}/${progress.total} · ${progress.chunkIndex + 1}/${progress.chunkCount}`}
            </p>
          )}

          <PayrollRunDetail run={selected} />
        </>
      )}

      {message && (
        <p role="status" aria-live="polite">
          {message}
        </p>
      )}
    </section>
  );
}
