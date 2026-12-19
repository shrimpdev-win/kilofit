import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ruleKey } from "./lib/presets";
import { backend } from "./lib/backend";
import type { ApiError, Estimate, EstimateFrame, Frame, Locale, QueueCounts, QueueItem, QueuePage, QueueSort, Row, Rules } from "./lib/types";
import { errorKeyFor, hasHangul, koT, type Translate } from "./lib/i18n";

export type ReportError = (error: unknown) => void;
const allFormats = { states: [], formats: [] };
const insertionOrder = { by: "order", dir: "asc" } as const;
/** The backend's largest page: fewer round trips leave less room for a change between pages. */
const pageSize = 1000;
export const isStaleRevision = (error: unknown) => !!error && typeof error === "object" && "code" in error && error.code === "staleRevision";
const formatByExtension: Record<string, string> = { jpg: "jpeg", png: "png", webp: "webp" };
/** Progress rows carry the file name but not the format the queue shows after a refresh. */
export function writtenFormat(row: Pick<Row, "outputBytes" | "outputName">) {
  if (row.outputBytes === null || !row.outputName) return null;
  return formatByExtension[row.outputName.slice(row.outputName.lastIndexOf(".") + 1).toLowerCase()] ?? null;
}
export type EstimateErrors = Record<string, ApiError>;
const needsAttention = (estimate?: Estimate) => estimate && ["skipGrowth", "targetUnmet", "holdCrop", "needFormat"].includes(estimate.predicted);
/** Korean keeps the backend's own sentence; other languages use the translated sentence for the code. */
export function estimateErrorText(error: ApiError, t: Translate = koT) {
  const message = error.message?.trim() ?? "";
  if (t.locale === "ko" && message) return message;
  const key = errorKeyFor(error.code);
  if (key) return t(key);
  return message && !hasHangul(message) ? message : t("errors.estimateFailed");
}

function queueGroup(row: QueueItem, estimate?: Estimate, failed?: boolean): keyof Omit<QueueCounts, "all" | "byFormat"> {
  if (row.outcome === "failed") return "fail";
  if (row.outcome === "written" || row.outcome === "keptOriginal") return "done";
  if (row.outcome === "skipped" || row.outcome === "canceled" || (row.outcome === "queued" && (failed || needsAttention(estimate)))) return "warn";
  return "wait";
}

export function countRows(items: QueueItem[], estimates: Record<string, Estimate>, errors: EstimateErrors = {}): QueueCounts {
  const counts: QueueCounts = { all: items.length, done: 0, wait: 0, warn: 0, fail: 0, byFormat: {} };
  for (const row of items) {
    counts[queueGroup(row, estimates[row.id], !!errors[row.id])]++;
    counts.byFormat[row.format] = (counts.byFormat[row.format] ?? 0) + 1;
  }
  return counts;
}

export function useQueue(queueId: string | null, reportError: ReportError) {
  const [page, setPage] = useState<QueuePage | null>(null);
  const [items, setItems] = useState<QueueItem[]>([]);
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const [selectedId, select] = useState<string | null>(null);
  const [view, setView] = useState<"table" | "tiles">("table");
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [formatFilter, setFormatFilter] = useState("");
  const [sort, setSort] = useState<QueueSort>(insertionOrder);
  const [openSidebar, setOpenSidebar] = useState(false);
  const [sourceVersions, setSourceVersions] = useState(() => new Map<string, string>());
  const knownIds = useRef(new Set<string>());
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    if (!queueId) return;
    const ticket = ++generation.current;
    const rows: QueueItem[] = [];
    let result: QueuePage;
    let attempt = 0;
    do {
      rows.length = 0;
      let revision: number | undefined;
      do {
        result = await backend.listInputs({ queueId, query: "", sort: insertionOrder, filter: allFormats, offset: rows.length, limit: pageSize });
        if (ticket !== generation.current) return;
        revision ??= result.revision;
        if (result.revision !== revision) break;
        rows.push(...result.items);
      } while (result.nextCursor !== null && result.items.length && rows.length < result.matchedCount);
      if (revision === result.revision) break;
      if (++attempt > 2) throw { code: "staleRevision" };
    } while (true);
    const previous = knownIds.current;
    const next = new Set(rows.map(row => row.id));
    knownIds.current = next;
    setChecked(current => {
      const checked = new Set([...current].filter(id => next.has(id)));
      for (const id of next) if (!previous.has(id)) checked.add(id);
      return checked.size === current.size && [...checked].every(id => current.has(id)) ? current : checked;
    });
    const versions = new Map(rows.map(row => [row.id,
      [row.bytes, row.width, row.height, row.format, row.thumb?.rev, row.thumb?.url].join("|")]));
    setSourceVersions(old => old.size === versions.size && rows.every(row => old.get(row.id) === versions.get(row.id)) ? old : versions);
    setItems(rows);
    setPage(result);
    select(current => current && next.has(current) ? current : rows[0]?.id ?? null);
    return result.revision;
  }, [queueId]);
  useEffect(() => {
    void refresh().catch(reportError);
    return () => { ++generation.current; };
  }, [refresh, reportError]);

  const applyFrame = useCallback((frame: Frame) => {
    if (!frame.rows.length) return;
    const changes = new Map(frame.rows.map(r => [r.id, r]));
    setItems(old => old.map(item => {
      const row = changes.get(item.id);
      return row ? { ...item, outcome: row.outcome, reason: row.reason, outputBytes: row.outputBytes,
        outputWidth: row.width, outputHeight: row.height, outputName: row.outputName, outputFormat: writtenFormat(row) } : item;
    }));
  }, []);
  const toggle = (id: string) => setChecked(old => {
    const next = new Set(old);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const toggleVisible = (visible: QueueItem[]) => setChecked(old => {
    const next = new Set(old);
    const all = visible.every(row => next.has(row.id));
    for (const row of visible) {
      if (all) next.delete(row.id);
      else next.add(row.id);
    }
    return next;
  });
  return { page, items, sourceVersions, selectedId, select, checked, toggle, toggleVisible, view, setView, query, setQuery, statusFilter,
    setStatusFilter, formatFilter, setFormatFilter, sort, setSort, openSidebar, setOpenSidebar, refresh, applyFrame };
}

// Building a collator costs far more than comparing with one.
const collators = new Map<string, Intl.Collator>();
function collatorFor(locale: Locale) {
  let collator = collators.get(locale);
  if (!collator) collators.set(locale, collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" }));
  return collator;
}

export function filterRows(items: QueueItem[], query: string, status: string, format: string, sort: QueueSort,
  estimates: Record<string, Estimate>, errors: EstimateErrors = {}, locale: Locale = "ko") {
  const search = query.trim().toLocaleLowerCase();
  const visible = items.filter(row => {
    if (format && row.format.toLowerCase() !== format.toLowerCase()) return false;
    if (search && !(row.relativeDir + "/" + row.displayName).toLocaleLowerCase().includes(search)) return false;
    return status === "all" || status === queueGroup(row, estimates[row.id], !!errors[row.id]);
  });
  if (sort.by === "order") return sort.dir === "asc" ? visible : visible.reverse();
  const direction = sort.dir === "asc" ? 1 : -1;
  const names = collatorFor(locale);
  return visible.sort((a, b) => {
    if (sort.by === "name") return direction * names.compare(a.displayName, b.displayName);
    if (sort.by === "status") return direction * a.outcome.localeCompare(b.outcome);
    return direction * (sort.by === "bytes" ? a.bytes - b.bytes : a.width * a.height - b.width * b.height);
  });
}

type EstimateState = { estimates: Record<string, Estimate>; estimateErrors: EstimateErrors };
const noEstimates: EstimateState = { estimates: {}, estimateErrors: {} };

/** Merges one channel frame: a success clears that item's earlier error, and an error drops its earlier estimate. */
export function mergeEstimateFrame(state: EstimateState, frame: Pick<EstimateFrame, "rows" | "errors">): EstimateState {
  const failed = (frame.errors ?? []).filter((error): error is ApiError & { itemId: string } => !!error.itemId);
  if (!frame.rows.length && !failed.length) return state;
  const estimates = { ...state.estimates }, estimateErrors = { ...state.estimateErrors };
  for (const row of frame.rows) { estimates[row.id] = row; delete estimateErrors[row.id]; }
  for (const error of failed) { estimateErrors[error.itemId] = error; delete estimates[error.itemId]; }
  return { estimates, estimateErrors };
}

export function useEstimates(queueId: string | null, ids: string[], rules: Rules, busy: boolean, reportError: ReportError,
  uncheckedSelection: string | null = null, versions?: ReadonlyMap<string, string>) {
  const [state, setState] = useState<EstimateState>(noEstimates);
  const revision = useRef(0);
  const key = ruleKey(rules);
  const stableRules = useMemo(() => rules, [key]);
  // A running batch replaces `ids` with every progress frame, and nothing is estimated until it ends.
  const selectionKey = useMemo(() => busy ? "[]" : JSON.stringify(ids), [ids, busy]);
  const selection = useMemo<string[]>(() => JSON.parse(selectionKey), [selectionKey]);
  const cached = useRef(noEstimates);
  const individualRev = useRef(0);
  useEffect(() => {
    cached.current = noEstimates;
    setState(noEstimates);
  }, [queueId, key]);
  const previousVersions = useRef(versions);
  useEffect(() => {
    const previous = previousVersions.current;
    previousVersions.current = versions;
    if (!versions || !previous || versions === previous) return;
    const estimates = { ...cached.current.estimates }, estimateErrors = { ...cached.current.estimateErrors };
    let changed = false;
    for (const [id, version] of previous) {
      if (versions.get(id) === version) continue;
      if (id in estimates || id in estimateErrors) {
        delete estimates[id];
        delete estimateErrors[id];
        changed = true;
      }
    }
    if (changed) {
      cached.current = { estimates, estimateErrors };
      setState(cached.current);
    }
  }, [versions]);
  function merge(frame: Pick<EstimateFrame, "rows" | "errors">) {
    cached.current = mergeEstimateFrame(cached.current, frame);
    setState(cached.current);
  }
  useEffect(() => {
    if (!queueId || !uncheckedSelection || (versions && !versions.has(uncheckedSelection)) || busy || cached.current.estimates[uncheckedSelection] || cached.current.estimateErrors[uncheckedSelection]) return;
    let active = true;
    const rev = ++individualRev.current;
    const timer = window.setTimeout(async () => {
      try {
        const result = await backend.estimateItem(queueId, uncheckedSelection, stableRules, rev);
        if (active && result.rev === rev) merge({ rows: [result.row] });
      } catch (cause) {
        if (!active) return;
        const error: ApiError = {
          itemId: uncheckedSelection, retryable: false,
          code: cause && typeof cause === "object" && "code" in cause ? String(cause.code) : "estimateError",
          message: cause && typeof cause === "object" && "message" in cause ? String(cause.message) : String(cause),
        };
        merge({ rows: [], errors: [error] });
      }
    }, 250);
    return () => { active = false; window.clearTimeout(timer); };
  }, [queueId, uncheckedSelection, stableRules, busy, versions]);
  useEffect(() => {
    const rev = ++revision.current;
    let alive = true;
    let estimateId: string | null = null;
    let reportedGeneral = false;
    const pending = selection.filter(id => (!versions || versions.has(id)) && !cached.current.estimates[id] && !cached.current.estimateErrors[id]);
    if (!queueId || !pending.length || busy) return;
    const cancel = (id: string) => void backend.cancelEstimate(queueId, id).catch(() => {});
    const timer = window.setTimeout(() => {
      void backend.estimateItems({ queueId, ids: pending, rules: stableRules, rev }, frame => {
        if (!alive || frame.rev !== rev || frame.status === "canceled") return;
        merge(frame);
        const general = frame.errors?.find(error => !error.itemId);
        if (general && !reportedGeneral) { reportedGeneral = true; reportError(general); }
      }).then(handle => {
        estimateId = handle.estimateId;
        if (!alive) cancel(estimateId);
      }).catch(error => { if (alive) reportError(error); });
    }, 250);
    return () => { alive = false; window.clearTimeout(timer); if (estimateId) cancel(estimateId); };
  }, [queueId, selection, stableRules, busy, reportError, versions]);
  return state;
}
