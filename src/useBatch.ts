import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ruleKey } from "./lib/presets";
import { backend, isNative } from "./lib/backend";
import type { Destination, Frame, PreviewResult, QueueItem, QueuePage, Row, Rules, State, Summary } from "./lib/types";
import { isStaleRevision, type ReportError } from "./useQueue";
import { describeError, koT, type Translate } from "./lib/i18n";

/** Options for a confirmation: `danger` styles the confirm button as destructive; `cancelLabel` renames the cancel button. */
export type AskOptions = { danger?: boolean; cancelLabel?: string };
export type Ask = (title: string, message: string, confirmLabel?: string, options?: AskOptions) => Promise<boolean>;
export type Question = { title: string; message: string; confirmLabel?: string; danger?: boolean; cancelLabel?: string };
type BatchInput = {
  queueId: string | null; page: QueuePage | null; checked: Set<string>; items: QueueItem[];
  rules: Rules; destination: Destination; outputPath: string;
  ask: Ask; refresh: () => Promise<number | void>; applyFrame: (frame: Frame) => void; reportError: ReportError;
  t?: Translate;
};

function summarizeRetry(ids: Set<string>, rows: Map<string, Row>, frame: Frame, priorMs: number): Summary {
  const result: Summary = { ...frame.summary, total: ids.size, written: 0, keptOriginal: 0, skipped: 0, failed: 0,
    canceled: 0, inputBytesWithOutput: 0, outputBytes: 0, elapsedMs: priorMs + frame.summary.elapsedMs };
  for (const id of ids) {
    const row = rows.get(id);
    if (!row || row.outcome === "working" || row.outcome === "queued") continue;
    result[row.outcome]++;
    if (row.outputBytes !== null && (row.outcome === "written" || row.outcome === "keptOriginal")) {
      result.inputBytesWithOutput += row.inputBytes;
      result.outputBytes += row.outputBytes;
    }
  }
  return result;
}

function useProgressRefresh(refresh: BatchInput["refresh"], reportError: ReportError) {
  const schedule = useRef({ active: null as Promise<void | number> | null, pending: false, last: -Infinity, timer: 0 });
  useEffect(() => () => {
    window.clearTimeout(schedule.current.timer);
    schedule.current.pending = false;
  }, []);
  return function request(terminal: boolean) {
    const state = schedule.current;
    function start() {
      state.last = Date.now();
      return refresh();
    }
    function progress() {
      if (state.active || !state.pending) return;
      const delay = 500 - (Date.now() - state.last);
      if (delay > 0) {
        state.timer = window.setTimeout(progress, delay);
        return;
      }
      state.pending = false;
      track(start());
    }
    function track(promise: Promise<void | number>) {
      state.active = promise;
      // Workers keep changing the queue while it is read. The next refresh catches up, and the last one must succeed.
      void promise.catch(error => { if (terminal || !isStaleRevision(error)) reportError(error); }).finally(() => {
        if (state.active !== promise) return;
        state.active = null;
        progress();
      });
      return promise;
    }
    window.clearTimeout(state.timer);
    state.pending = !terminal;
    if (terminal) return track(state.active ? state.active.then(start, start) : start());
    progress();
  };
}

// Register before dispatching native work. A confirmed close can arrive before the IPC returns a job ID.
function guardNativeClose(ask: Ask, translate: () => Translate, report: ReportError, current: () => boolean) {
  const handle = getCurrentWindow();
  let requested = false, asking = false, ended = false, cancelSent = false, closing = false;
  let id: string | null = null;
  let removal: Promise<void> | undefined;
  const unsubscribe = () => removal ??= ready.then(stop => stop());
  async function advance() {
    if (!requested || closing || !current()) return;
    if (ended) {
      closing = true;
      await unsubscribe();
      if (typeof handle.destroy === "function") {
        try { await handle.destroy(); return; }
        catch { /* Some capabilities only grant close. */ }
      }
      await handle.close();
    } else if (id && !cancelSent) {
      cancelSent = true;
      await backend.controlJob(id, "cancel");
    }
  }
  function failed(error: unknown) {
    requested = cancelSent = closing = false;
    report(error);
  }
  const ready: Promise<() => void> = handle.onCloseRequested(async event => {
    event.preventDefault();
    if (!current() || asking || requested) return;
    asking = true;
    try {
      const t = translate();
      requested = await ask(t("confirm.quitTitle"), t("confirm.quitBody"), t("confirm.quitConfirm"), { danger: true, cancelLabel: t("confirm.quitKeep") });
      await advance();
    } catch (error) { failed(error); }
    finally { asking = false; }
  });
  return {
    ready,
    requested: () => requested,
    started(jobId: string) { id = jobId; void advance().catch(failed); },
    finish() {
      ended = true;
      if (requested) void advance().catch(failed);
      else void unsubscribe().catch(() => {});
    },
    dispose() { void unsubscribe().catch(() => {}); },
  };
}

export function useBatch(input: BatchInput) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [terminalNotice, setTerminalNotice] = useState<{ id: number; state: "completed" | "canceled"; summary: Summary } | null>(null);
  const [jobState, setJobState] = useState<State | null>(null);
  const [planning, setPlanning] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [blockedReason, setBlockedReason] = useState<string | null>(null);
  const [minTriedById, setMinTriedById] = useState<Record<string, number>>({});
  const results = useRef(new Map<string, Row>());
  const targets = useRef(new Set<string>());
  const startedWith = useRef(new Map<string, { rules: Rules; destination: Destination }>());
  const savedWith = useRef(new Map<string, Rules>());
  const generation = useRef(0);
  const locked = useRef(false);
  const activeJob = useRef(false);
  const requestRefresh = useProgressRefresh(input.refresh, input.reportError);
  const closeGuard = useRef<ReturnType<typeof guardNativeClose> | null>(null);
  const isLocked = useCallback(() => locked.current || activeJob.current || !!closeGuard.current?.requested(), []);
  const finalRefresh = useRef<Promise<number | void> | undefined>(undefined);
  const latestInput = useRef(input);
  latestInput.current = input;
  const busy = !!jobState && !["completed", "canceled"].includes(jobState);
  useEffect(() => () => {
    ++generation.current;
    closeGuard.current?.dispose();
  }, []);

  function receive(ticket: number, retryMs: number | null) {
    let last = -1;
    let terminalSeen = false;
    return (frame: Frame) => {
      if (ticket !== generation.current || frame.seq <= last) return;
      last = frame.seq;
      activeJob.current = frame.state !== "completed" && frame.state !== "canceled";
      if (activeJob.current) closeGuard.current?.started(frame.jobId);
      else closeGuard.current?.finish();
      setJobId(frame.jobId);
      setJobState(frame.state);
      setBlockedReason(frame.state === "blocked" ? frame.reason ?? null : null);
      const sizes: Record<string, number> = {};
      for (const row of frame.rows) {
        if (row.minTriedBytes != null) sizes[row.id] = row.minTriedBytes;
      }
      if (Object.keys(sizes).length) setMinTriedById(old => ({ ...old, ...sizes }));
      for (const row of frame.rows) {
        results.current.set(row.id, row);
        const saved = startedWith.current.get(row.id);
        if (saved && (row.outcome === "written" || row.outcome === "keptOriginal")) savedWith.current.set(row.id, saved.rules);
      }
      input.applyFrame(frame);
      const totals = retryMs === null || frame.summary.total === targets.current.size
        ? frame.summary : summarizeRetry(targets.current, results.current, frame, retryMs);
      setSummary(totals);
      const state = frame.state;
      if (state === "completed" || state === "canceled") {
        setTerminalNotice(previous => previous?.id === ticket ? previous : { id: ticket, state, summary: totals });
      } else {
        setTerminalNotice(null);
      }
      void backend.ackProgress(frame.jobId, frame.seq).catch(input.reportError);
      const terminal = !activeJob.current;
      if (terminal && !terminalSeen) finalRefresh.current = requestRefresh(true);
      else if (!terminalSeen && frame.needsRefresh) requestRefresh(false);
      terminalSeen ||= terminal;
      if (frame.state === "blocked") input.reportError({ code: frame.reason === "diskFull" || frame.reason === "recoveryRequired" ? frame.reason : "destinationUnavailable" });
    };
  }

  async function prepare(ids: string[], expectedRevision: number) {
    const { queueId, page, rules, destination, ask } = input;
    if (!queueId || !page) return;
    const t = input.t ?? koT;
    const plan = await backend.planBatch({ queueId, expectedRevision, ids, rules, destination });
    if (!plan.targetCount) throw plan.warnings.length ? new Error(plan.warnings.join("\n")) : { code: "noTargets", message: "" };
    const requiresApproval = plan.requiresReplaceApproval || plan.requiresOverwriteConfirm;
    if (plan.warnings.length || (requiresApproval && !isNative)) {
      const title = t(plan.requiresReplaceApproval ? "confirm.replaceTitle" : plan.requiresOverwriteConfirm ? "confirm.overwriteTitle" : "confirm.planTitle");
      const ok = await ask(title, [plan.outputFolderDisplay, ...plan.warnings, ...plan.conflicts.slice(0, 5)].join("\n"), t("confirm.runConfirm"),
        plan.requiresReplaceApproval || plan.requiresOverwriteConfirm ? { danger: true } : undefined);
      if (!ok) return;
    }
    let approvalId: string | null = null;
    if (requiresApproval) {
      const approval = await backend.confirmReplace(plan.planId);
      if (!approval) return;
      approvalId = approval.approvalId;
    }
    return { planId: plan.planId, approvalId, requestId: crypto.randomUUID() };
  }

  async function execute(retrying: boolean) {
    const { checked, rules, destination, items, page } = input;
    if (!input.queueId || !page || page.activeScanIds.length || busy || isLocked()) return;
    if (retrying && !jobId) return;
    const ids = items.filter(row => retrying ? targets.current.has(row.id) && row.outcome === "failed" : checked.has(row.id)).map(row => row.id);
    if (!ids.length) return;
    locked.current = true;
    setPlanning(true);
    const ticket = ++generation.current;
    let guard: ReturnType<typeof guardNativeClose> | null = null;
    let accepted = false;
    try {
      if (isNative) {
        guard = guardNativeClose(input.ask, () => latestInput.current.t ?? koT, input.reportError, () => generation.current === ticket);
        closeGuard.current = guard;
        await guard.ready;
      }
      if (guard?.requested() || ticket !== generation.current) return;
      const reuse = retrying && ids.every(id => {
        const previous = startedWith.current.get(id);
        return previous && ruleKey(previous.rules) === ruleKey(rules) &&
          (Object.keys(destination) as (keyof Destination)[]).every(key => previous.destination[key] === destination[key]);
      });
      let revision = page.revision;
      if (retrying && !reuse && finalRefresh.current) {
        // The returned revision is available even before React commits the refreshed page.
        const refreshed = await finalRefresh.current.catch(() => input.refresh());
        revision = Math.max(revision, latestInput.current.page?.revision ?? revision, refreshed ?? revision);
      }
      if (guard?.requested() || ticket !== generation.current) return;
      const plan = reuse ? undefined : await prepare(ids, revision);
      if ((!reuse && !plan) || guard?.requested() || ticket !== generation.current) return;
      const onFrame = receive(ticket, retrying ? summary?.elapsedMs ?? 0 : null);
      const accept = () => {
        if (accepted) return;
        accepted = true;
        if (!retrying) {
          targets.current = new Set(ids);
          results.current.clear();
          setSummary(null);
        } else {
          for (const id of ids) results.current.delete(id);
        }
        for (const id of ids) startedWith.current.set(id, { rules, destination });
        setMinTriedById({});
        setBlockedReason(null);
        setTerminalNotice(null);
        activeJob.current = true;
        setJobState("running");
      };
      const listener = (frame: Frame) => {
        if (ticket !== generation.current) return;
        accept();
        onFrame(frame);
      };
      const job = plan
        ? await backend.startBatch(plan, listener)
        : await backend.retryFailed({ jobId: jobId!, ids, requestId: crypto.randomUUID() }, listener);
      if (ticket !== generation.current) return;
      accept();
      if (activeJob.current) guard?.started(job.jobId);
      setJobId(job.jobId);
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "canceled")) input.reportError(error);
    } finally {
      if (!accepted) guard?.finish();
      locked.current = false;
      setPlanning(false);
    }
  }

  const run = () => execute(false);
  const retry = () => execute(true);

  async function control(action: "cancel" | "pause" | "resume") {
    if (!jobId || !busy) return;
    try {
      const t = input.t ?? koT;
      if (action === "cancel" && !await input.ask(t("confirm.cancelRunTitle"), t("confirm.cancelRunBody"), t("confirm.cancelRunConfirm"),
        { danger: true, cancelLabel: t("confirm.cancelRunKeep") })) return;
      await backend.controlJob(jobId, action);
    } catch (error) { input.reportError(error); }
  }

  function resetBatch() {
    finalRefresh.current = undefined;
    ++generation.current;
    results.current.clear();
    targets.current.clear();
    startedWith.current.clear();
    savedWith.current.clear();
    setBlockedReason(null);
    setMinTriedById({});
    setSummary(null);
    setTerminalNotice(null);
    setJobId(null);
    setJobState(null);
  }
  const openOutput = () => void backend.openOutputFolder(jobId, input.outputPath || null).catch(input.reportError);
  return { run, retry, control, openOutput, summary, terminalNotice, jobState, busy, planning, startedWith, savedWith, blockedReason, minTriedById, resetBatch, isLocked };
}

const imageUrls = (result: PreviewResult) => new Set([result.before.url, result.after.url]);
/** Rejects when an image is no longer cached by the backend. */
function probeImages(urls: Set<string>) {
  return Promise.all([...urls].map(async url => {
    const probe = new Image();
    probe.src = url;
    await probe.decode();
  }));
}

export function usePreview(queueId: string | null, selected: QueueItem | null, rules: Rules, final: boolean, sourceReplaced: boolean, t: Translate = koT,
  sourceVersion = "") {
  const [image, setImage] = useState<{ key: string; result: PreviewResult; verified?: boolean } | null>(null);
  const nativeCandidates = useRef(new Map<string, { result: PreviewResult; version: string }>());
  const [previewLoading, setLoading] = useState(false);
  // Keep the raw error so a language switch re-renders its text.
  const [previewFailure, setError] = useState<{ error: unknown } | null>(null);
  const revision = useRef(0);
  const id = selected?.id;
  const rulesKey = ruleKey(rules);
  // Equal rules often arrive as a new object; only their content may start another conversion.
  const stableRules = useMemo(() => rules, [rulesKey]);
  const key = JSON.stringify([queueId, id, rulesKey]);
  useEffect(() => {
    let live = true;
    const rev = ++revision.current;
    const candidate = final && isNative ? nativeCandidates.current.get(key) : null;
    const cached = candidate?.result;
    setImage(cached && !sourceReplaced ? { key, result: cached } : null);
    setError(null);
    setLoading(!!(queueId && id));
    if (!queueId || !id) return;
    if (final && isNative && sourceReplaced) {
      const expired = () => {
        if (!live) return;
        nativeCandidates.current.delete(key);
        setImage(null);
        setError({ error: { code: "previewError" } });
        setLoading(false);
      };
      if (!cached) { expired(); return; }
      const urls = imageUrls(cached);
      const onImageError = (event: Event) => {
        const target = event.target;
        if (target instanceof HTMLImageElement && urls.has(target.currentSrc || target.src)) expired();
      };
      document.addEventListener("error", onImageError, true);
      void probeImages(urls).then(() => {
        if (live && nativeCandidates.current.get(key) === candidate) {
          setImage({ key, result: cached, verified: true });
          setLoading(false);
        }
      }, expired);
      return () => { live = false; document.removeEventListener("error", onImageError, true); };
    }
    const timer = window.setTimeout(async () => {
      try {
        // The batch just wrote what this preview already shows; convert again only if its images have expired.
        if (candidate && candidate.version === sourceVersion && await probeImages(imageUrls(candidate.result)).then(() => true, () => false)) return;
        if (!live) return;
        const result = await backend.getPreview(queueId, id, stableRules, rev, 1536);
        if (live && result.rev === rev) {
          setImage({ key, result });
          if (isNative && result.isFinal && !final) {
            const candidates = nativeCandidates.current;
            candidates.delete(key);
            candidates.set(key, { result, version: sourceVersion });
            if (candidates.size > 6) candidates.delete(candidates.keys().next().value!);
          }
        }
      } catch (error) {
        if (live && !cached) setError({ error });
      } finally {
        if (live) setLoading(false);
      }
    }, 250);
    return () => { live = false; window.clearTimeout(timer); };
  }, [queueId, id, stableRules, final, key, sourceReplaced, sourceVersion]);
  const preview = image?.key === key ? image.result : null;
  return { preview, previewLoading, previewError: previewFailure ? errorText(previewFailure.error, t) : null, previewFinal: final && !!preview?.isFinal && (!isNative || !sourceReplaced || !!image?.verified) };
}

export function isReadOnlyStorage(error: unknown) {
  return !!error && typeof error === "object" && "code" in error && error.code === "readOnlyStorage";
}

/** Error sentence in the current language (Korean keeps the backend's own sentence). */
export function errorText(error: unknown, t: Translate = koT) {
  return describeError(error, t);
}

export function useConfirmation() {
  const [question, setQuestion] = useState<Question | null>(null);
  const pending = useRef<((answer: boolean) => void) | null>(null);
  const ask: Ask = useCallback((title, message, confirmLabel, options) => {
    pending.current?.(false);
    return new Promise(resolve => {
      pending.current = resolve;
      setQuestion({ title, message, confirmLabel, ...options });
    });
  }, []);
  const answer = (accepted: boolean) => {
    pending.current?.(accepted);
    pending.current = null;
    setQuestion(null);
  };
  useEffect(() => () => pending.current?.(false), []);
  return { question, ask, answer };
}

