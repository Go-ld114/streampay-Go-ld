"use client";

import { useT } from "@/lib/i18n/provider";
import type { PayrollRun } from "@/lib/payroll/run";
import {
  buildPayrollRunReport,
  serializePayrollRunReportCsv,
  serializePayrollRunReportJson,
  summarizeRun,
  totalsByAsset,
} from "@/lib/payroll/run";

export interface PayrollRunDetailProps {
  run: PayrollRun;
  /** Retry-failed-only: resets failed lines to pending and resumes. */
  onRetryFailed?: () => void;
  /** Optional override for downloading/tests; defaults to a browser download. */
  onExport?: (filename: string, content: string, mime: string) => void;
}

/**
 * Payroll run detail (issue #779): shows per-line succeeded / failed / pending
 * outcomes, per-asset totals in smallest units, a retry-failed-only action,
 * and CSV / JSON report export. Presentational: the parent owns persistence
 * and execution.
 */
export function PayrollRunDetail({ run, onRetryFailed, onExport }: PayrollRunDetailProps) {
  const t = useT();
  const summary = summarizeRun(run);
  const totals = totalsByAsset(run.lines);

  const exportReport = (format: "csv" | "json") => {
    const report = buildPayrollRunReport(run);
    const content = format === "csv" ? serializePayrollRunReportCsv(report) : serializePayrollRunReportJson(report);
    const filename = `${run.id}-report.${format}`;
    const mime = format === "csv" ? "text/csv" : "application/json";
    if (onExport) {
      onExport(filename, content, mime);
      return;
    }
    if (typeof window === "undefined") return;
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = filename;
    anchor.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section aria-label={run.name}>
      <header>
        <h2>{run.name}</h2>
        <p>{`${run.periodStart} – ${run.periodEnd} · ${run.state}`}</p>
        <p>{`${summary.succeeded}/${summary.total} · failed ${summary.failed} · pending ${summary.pending + summary.submitting}`}</p>
      </header>

      <ul>
        {totals.map((total) => (
          <li key={total.asset}>
            {`${total.asset}: ${total.amount.toString()} (${total.lineCount})`}
          </li>
        ))}
      </ul>

      <table>
        <thead>
          <tr>
            <th>{run.periodStart}</th>
            <th>{run.periodEnd}</th>
            <th>{run.creator}</th>
            <th>{run.name}</th>
          </tr>
        </thead>
        <tbody>
          {run.lines.map((line) => {
            const outcome = run.outcomes[line.id];
            return (
              <tr key={line.id} data-status={outcome?.status ?? "pending"}>
                <td>{line.id}</td>
                <td>{line.recipient}</td>
                <td>{line.asset}</td>
                <td>{line.amount.toString()}</td>
                <td>{outcome?.status ?? "pending"}</td>
                <td>{outcome?.streamId ?? ""}</td>
                <td>{outcome?.error ?? ""}</td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <div>
        <button type="button" onClick={() => exportReport("csv")}>
          {t("payrollReport.exportCsv")}
        </button>
        <button type="button" onClick={() => exportReport("json")}>
          {t("payrollReport.exportJson")}
        </button>
        {run.state === "partially_failed" && summary.failed > 0 && onRetryFailed ? (
          <button type="button" onClick={onRetryFailed}>
            {t("listings.retry")}
          </button>
        ) : null}
      </div>
    </section>
  );
}
