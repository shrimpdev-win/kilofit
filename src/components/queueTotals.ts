import type { ApiError, Estimate, QueueItem, Summary } from "../lib/types";
import { koT, type Translate } from "../lib/i18n";

type QueuePresentation = {
  items: QueueItem[];
  checked: Set<string>;
  estimates: Record<string, Estimate>;
  estimateErrors?: Record<string, ApiError>;
  isPreviousResult: (item: QueueItem) => boolean;
  hasPreviousResults: boolean;
  summary: Summary | null;
};

export function estimatedOutputBytes(item: QueueItem, estimate?: Estimate) {
  if (estimate?.predicted === "keepOriginal") return item.bytes;
  if (estimate?.predicted === "write") return estimate.estimatedBytes;
  return null;
}

export const estimateBasis = (measured: number, selected: number, failed: number, t: Translate = koT) =>
  t("queue.estimateBasis", { measured, total: selected }) + (failed ? " · " + t("queue.estimateFailedCount", { n: failed }) : "");

export function queueTotals(workbench: QueuePresentation) {
  const { checked, estimates, summary } = workbench;
  const actual = workbench.hasPreviousResults ? null : summary;
  if (actual) {
    return { actual, measured: actual.total, failed: 0, input: actual.inputBytesWithOutput, output: actual.outputBytes };
  }
  // `measured` counts only successful estimates (the totals' basis); failed estimates are reported separately.
  let measured = 0, failed = 0, input = 0, output = 0;
  for (const item of workbench.items) {
    if (!checked.has(item.id)) continue;
    const previous = workbench.isPreviousResult(item);
    const pending = item.outcome === "queued" || previous;
    const estimate = estimates[item.id];
    if (pending && !estimate && workbench.estimateErrors?.[item.id]) failed++;
    if ((pending && !estimate) || item.outcome === "working") continue;
    measured++;
    const bytes = pending ? estimatedOutputBytes(item, estimate) : item.outputBytes;
    if (bytes === null) continue;
    input += item.bytes;
    output += bytes;
  }
  return { actual, measured, failed, input, output };
}
