import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { backend } from "./lib/backend";
import { builtinPresets, ruleKey } from "./lib/presets";
import type { Capabilities, Destination, Estimate, PresetDraft, QueueItem, Rules, ScanResult } from "./lib/types";
import { errorText, isReadOnlyStorage, useBatch, useConfirmation, usePreview, type Ask } from "./useBatch";
import { useAppearance, usePresets } from "./usePreferences";
import { countRows, filterRows, isStaleRevision, useEstimates, useQueue, type EstimateErrors } from "./useQueue";
import { queueTotals } from "./components/queueTotals";
import { createTranslator, resolveLocale, type Translate } from "./lib/i18n";

/** A notice is kept as a function of the translator so switching languages rewrites it. */
type NoticeSource = string | ((t: Translate) => string);
type NoticeTone = "info" | "warn" | "error";
/** Keeps the start and the extension of a long file name. */
const shortName = (name: string) => name.length > 32 ? name.slice(0, 20) + "…" + name.slice(-10) : name;

const defaultDestination: Destination = { folderId: null, folderPath: null, pattern: "{name}_compressed",
  preserveTree: false, collision: "number", replaceSource: false };

const noEstimates: Record<string, Estimate> = {};
const noEstimateErrors: EstimateErrors = {};

type AnyFunction = (...args: never[]) => unknown;
/** Gives every action one identity for the lifetime of the component. A call always runs the latest version. */
function useStableActions<T extends Record<string, AnyFunction>>(actions: T): T {
  const latest = useRef(actions);
  latest.current = actions;
  return useState(() => Object.fromEntries(Object.keys(actions).map(name =>
    [name, (...args: never[]) => latest.current[name](...args)])) as T)[0];
}
/** Keeps the previous object while every field is unchanged, so context consumers skip the render. */
export function useShallowMemo<T extends object>(value: T): T {
  const last = useRef(value);
  const keys = Object.keys(value) as (keyof T)[];
  if (keys.length !== Object.keys(last.current).length || keys.some(key => !Object.is(value[key], last.current[key]))) last.current = value;
  return last.current;
}

export function useWorkspaceController() {
  // "error" for failed actions, "warn" for skipped/inaccessible files, "info" when a scan only reports skipped duplicates.
  // The id grows with every notice, so a repeated text gets its full time again. 0: nothing was reported yet.
  const [shown, setShown] = useState<{ id: number; tone: NoticeTone; source: NoticeSource }>({ id: 0, tone: "warn", source: "" });
  const showNotice = useCallback((tone: NoticeTone, source: NoticeSource) => setShown(old => ({ id: old.id + 1, tone, source })), []);
  // A failed write proves read-only storage even before capabilities arrive; the banner then replaces per-save toasts.
  const [readOnlyDetected, setReadOnlyDetected] = useState(false);
  const [readOnlyNoticeOpen, setReadOnlyNoticeOpen] = useState(true);
  const reportError = useCallback((error: unknown) => {
    if (isReadOnlyStorage(error)) { setReadOnlyDetected(true); setReadOnlyNoticeOpen(true); return; }
    showNotice("error", t => errorText(error, t));
  }, [showNotice]);
  const [queueId, setQueueId] = useState<string | null>(null);
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null);
  const storageReadOnly = readOnlyDetected || !!capabilities?.features.storageReadOnly;
  const [rules, updateRules] = useState<Rules>(builtinPresets[0].rules);
  const [destination, setDestination] = useState(defaultDestination);
  const [loading, setLoading] = useState(true);
  const [picking, setPicking] = useState(false);
  const [compareOpen, setCompareOpen] = useState(false);
  const scanLock = useRef(false);
  const mutationLock = useRef(false);
  const [attempt, setAttempt] = useState(0);
  const confirmation = useConfirmation();
  const apply = useCallback((preset: PresetDraft) => {
    updateRules(preset.rules);
    setDestination(old => ({ ...old, pattern: preset.pattern }));
  }, []);
  const appearance = useAppearance(reportError, storageReadOnly);
  const locale = resolveLocale(appearance.settings.locale);
  const t = useMemo(() => createTranslator(locale), [locale]);
  const notice = typeof shown.source === "function" ? shown.source(t) : shown.source;
  // Preset confirmations (delete, restore built-ins) discard the user's own presets, so they are destructive.
  const confirmAsk = confirmation.ask;
  const presetAsk = useCallback<Ask>((title, message, confirmLabel, options) =>
    confirmAsk(title, message, confirmLabel, { danger: true, ...options }), [confirmAsk]);
  const presets = usePresets(presetAsk, reportError, apply, storageReadOnly, t);
  function setRules(next: Parameters<typeof updateRules>[0]) {
    presets.applyPreset("");
    updateRules(next);
  }
  const queue = useQueue(queueId, reportError);
  const outputPath = destination.folderPath ?? queue.page?.defaultOutputPath ?? appearance.settings.defaultOutputFolder ?? "";
  const batch = useBatch({ ...queue, queueId, rules, destination, outputPath, ask: confirmation.ask, reportError, t });
  const currentKey = ruleKey(rules);
  const isPreviousResult = useCallback((row: QueueItem) => {
    if (row.outcome !== "written" && row.outcome !== "keptOriginal") return false;
    const saved = batch.savedWith.current.get(row.id) ?? batch.startedWith.current.get(row.id)?.rules;
    return !saved || ruleKey(saved) !== currentKey;
  }, [currentKey, batch.startedWith, batch.savedWith]);
  const hasPreviousResults = queue.items.some(row => queue.checked.has(row.id) && isPreviousResult(row));
  const estimateIds = useMemo(() => {
    return queue.items.filter(row => {
      if (!queue.checked.has(row.id)) return false;
      if (row.outcome === "queued") return true;
      if (row.outcome === "written" || row.outcome === "keptOriginal") return isPreviousResult(row);
      const previous = batch.startedWith.current.get(row.id);
      return !previous || ruleKey(previous.rules) !== currentKey;
    }).map(row => row.id);
  }, [queue.items, queue.checked, currentKey, isPreviousResult, batch.startedWith]);
  const selected = queue.items.find(row => row.id === queue.selectedId) ?? null;
  const currentResult = !!selected && ["written", "keptOriginal"].includes(selected.outcome)
    && !isPreviousResult(selected);
  const uncheckedSelection = selected && !currentResult && !queue.checked.has(selected.id) ? selected.id : null;
  const { estimates, estimateErrors } = useEstimates(queueId, estimateIds, rules, batch.busy, reportError, uncheckedSelection, queue.sourceVersions);
  const counts = useMemo(() => countRows(queue.items, estimates, estimateErrors), [queue.items, estimates, estimateErrors]);
  // Estimates only decide the status group. Without a status filter, their frames must not sort the queue again.
  const grouped = queue.statusFilter !== "all";
  const groupEstimates = grouped ? estimates : noEstimates, groupErrors = grouped ? estimateErrors : noEstimateErrors;
  const visibleItems = useMemo(() => filterRows(queue.items, queue.query, queue.statusFilter, queue.formatFilter, queue.sort, groupEstimates, groupErrors, locale),
    [queue.items, queue.query, queue.statusFilter, queue.formatFilter, queue.sort, groupEstimates, groupErrors, locale]);
  const totals = useMemo(() => queueTotals({ items: queue.items, checked: queue.checked, estimates, estimateErrors, isPreviousResult,
    hasPreviousResults, summary: batch.summary }), [queue.items, queue.checked, estimates, estimateErrors, isPreviousResult, hasPreviousResults, batch.summary]);
  const page = useMemo(() => queue.page && { ...queue.page, counts }, [queue.page, counts]);
  const sourceReplaced = !!selected && !!batch.startedWith.current.get(selected.id)?.destination.replaceSource;
  const preview = usePreview(queueId, compareOpen ? selected : null, rules, currentResult, sourceReplaced, t,
    selected ? queue.sourceVersions.get(selected.id) : undefined);
  function openCompare(id: string) {
    queue.select(id);
    setCompareOpen(true);
  }
  const closeCompare = useCallback(() => setCompareOpen(false), []);
  const init = useRef<ReturnType<typeof boot> | null>(null);
  function boot() {
    return Promise.all([backend.openQueue(), backend.getCapabilities(), backend.listPresets(), backend.loadSettings()]);
  }
  const initPresets = presets.initialize, initSettings = appearance.initialize;
  useEffect(() => {
    let current = true;
    setLoading(true);
    init.current ??= boot();
    void init.current.then(([queue, caps, list, settings]) => {
      if (!current) return;
      setQueueId(queue.queueId);
      setCapabilities(caps);
      initPresets(list);
      initSettings(settings);
    }).catch(error => {
      if (current) { init.current = null; reportError(error); }
    }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [attempt, initPresets, initSettings, reportError]);

  const afterScan = useCallback(async (scan: ScanResult | null) => {
    if (!scan) return;
    await queue.refresh();
    const { duplicates, denied, unsupported } = scan.report;
    if (duplicates || denied.length || unsupported.length) {
      // Counts only, to stay within two lines. A single skipped file is named, since nothing else tells which one it was.
      const issues = [...denied, ...unsupported];
      showNotice(issues.length ? "warn" : "info", t => [t("scan.added", { n: scan.added }), duplicates ? t("scan.duplicates", { n: duplicates }) : "",
        denied.length ? t("scan.denied", { n: denied.length >= 500 ? "500+" : denied.length }) : "", unsupported.length ? t("scan.unsupported", { n: unsupported.length >= 500 ? "500+" : unsupported.length }) : "",
        issues.length === 1 ? shortName(issues[0].displayName) : ""].filter(Boolean).join(" · "));
    }
  }, [queue.refresh, showNotice]);

  const isBatchLocked = batch.isLocked;
  const scan = useCallback(async (start: () => Promise<ScanResult | null>) => {
    if (scanLock.current || mutationLock.current || isBatchLocked()) return;
    scanLock.current = true;
    setPicking(true);
    let timer: number;
    let finished = false;
    const poll = async () => {
      // Files are still being added; a later poll or the final refresh reads a settled queue.
      try { await queue.refresh(); } catch (error) { if (!isStaleRevision(error)) reportError(error); }
      if (!finished) timer = window.setTimeout(poll, 500);
    };
    timer = window.setTimeout(poll, 350);
    try { await afterScan(await start()); }
    catch (error) { reportError(error); }
    finally { finished = true; window.clearTimeout(timer); scanLock.current = false; setPicking(false); }
  }, [afterScan, queue.refresh, reportError, isBatchLocked]);
  async function pick(kind: "files" | "folder") {
    if (!queueId || batch.busy || batch.planning) return;
    await scan(() => backend.pickInputs(queueId, kind, true));
  }
  async function pickOutput() {
    try {
      const folder = await backend.pickOutput();
      if (folder) setDestination(old => ({ ...old, folderId: folder.folderId, folderPath: folder.displayPath }));
    } catch (error) { reportError(error); }
  }
  async function clearQueue() {
    if (!queueId || !queue.page || !queue.items.length || batch.isLocked() ||
        queue.page.activeScanIds.length || scanLock.current || mutationLock.current) return;
    mutationLock.current = true;
    try {
      await backend.clearQueue(queueId, queue.page.revision);
      batch.resetBatch();
      await queue.refresh();
    } catch (error) { reportError(error); }
    finally { mutationLock.current = false; }
  }
  async function removeChecked() {
    if (!queueId || !queue.page || !queue.checked.size || batch.isLocked() || mutationLock.current || queue.page.activeScanIds.length || scanLock.current) return;
    mutationLock.current = true;
    try {
      await backend.removeInputs(queueId, [...queue.checked], queue.page.revision);
      await queue.refresh();
    } catch (error) { reportError(error); }
    finally { mutationLock.current = false; }
  }

  const actions = useStableActions({
    toggle: queue.toggle, toggleVisible: () => queue.toggleVisible(visibleItems),
    applyPreset: presets.applyPreset, savePreset: presets.savePreset, presetAction: presets.presetAction,
    setAppearance: appearance.setAppearance, control: batch.control, openOutput: batch.openOutput, resetBatch: batch.resetBatch,
    answer: confirmation.answer, setRules, openCompare, pickOutput, pick, clearQueue, removeChecked,
    run: () => { if (!scanLock.current && !mutationLock.current) return batch.run(); },
    retry: () => { if (!scanLock.current && !mutationLock.current) return batch.retry(); },
    closeNotice: () => setShown(old => ({ ...old, source: "" })),
    /** For the toast's own timer and button: never closes a notice that arrived in the meantime. */
    dismissNotice: (id: number) => setShown(old => old.id === id ? { ...old, source: "" } : old),
    closeReadOnlyNotice: () => setReadOnlyNoticeOpen(false), restart: () => setAttempt(n => n + 1),
  });
  return useShallowMemo({ ...queue, ...presets, ...appearance, ...batch, ...preview, ...confirmation,
    page, visibleItems, selected, estimates, estimateErrors, totals, rules, capabilities, destination, setDestination,
    compareOpen, closeCompare, currentResult, outputPath,
    planning: batch.planning || picking || !!queue.page?.activeScanIds.length,
    queueId, scan, reportError, notice, noticeTone: shown.tone, noticeId: shown.id, loading, storageReadOnly, locale, t,
    readOnlyNotice: storageReadOnly && readOnlyNoticeOpen, isPreviousResult, hasPreviousResults, ...actions });
}

type Workbench = ReturnType<typeof useWorkspaceController>;
export const WorkbenchContext = createContext<Workbench | null>(null);
export function useWorkbench() {
  const value = useContext(WorkbenchContext);
  if (!value) throw new Error("WorkbenchContext provider required");
  return value;
}

