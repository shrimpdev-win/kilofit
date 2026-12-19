import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { backend } from "./lib/backend";
import { makeSamples } from "./lib/mockImages";
import { builtinPresets } from "./lib/presets";
import type { Destination, Frame, QueuePage, Row } from "./lib/types";
import { useBatch, useConfirmation, usePreview } from "./useBatch";

const mode = vi.hoisted(() => ({ native: false }));
vi.mock("./lib/backend", async importOriginal => {
  const original = await importOriginal<typeof import("./lib/backend")>();
  return { ...original, get isNative() { return mode.native; } };
});
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: vi.fn() }));
afterEach(() => { mode.native = false; vi.useRealTimers(); vi.restoreAllMocks(); });

it("requires approval for a conflicting output and keeps the job locked until its first progress frame", async () => {
  const item = makeSamples()[0].row;
  const page: QueuePage = { queueId:"q",revision:1,totalCount:1,matchedCount:1,
    counts:{all:1,wait:1,done:0,fail:0,warn:0,byFormat:{jpeg:1}},items:[item],nextCursor:null,activeScanIds:[],
    report:{duplicates:0,denied:[],unsupported:[]},defaultOutputPath:"output" };
  const destination: Destination = { folderPath:"output",folderId:null,replaceSource:false,collision:"overwrite",preserveTree:false,pattern:"{name}" };
  const ask = vi.fn().mockResolvedValue(true);
  const plan = vi.spyOn(backend,"planBatch").mockResolvedValue({ planId:"plan",targetCount:1,outputFolderDisplay:"output",
    conflicts:["photo.jpg"],warnings:[],examples:[],requiresOverwriteConfirm:true,requiresReplaceApproval:false });
  const approval = vi.spyOn(backend,"confirmReplace").mockResolvedValue({approvalId:"approval"});
  const start = vi.spyOn(backend,"startBatch").mockResolvedValue({jobId:"job"});
  vi.spyOn(backend,"ackProgress").mockResolvedValue();
  const input = { queueId:"q",page,checked:new Set([item.id]),items:[item],rules:builtinPresets[0].rules,destination,
    outputPath:"output",applyFrame:vi.fn(),refresh:vi.fn().mockResolvedValue(undefined),reportError:vi.fn(),ask };
  const {result} = renderHook(() => useBatch(input));
  await act(async () => { await result.current.run(); await result.current.run(); });
  expect(plan).toHaveBeenCalledTimes(1);
  expect(approval).toHaveBeenCalledWith("plan");
  expect(ask.mock.calls[0][3]).toEqual({ danger: true });
  expect(start.mock.calls[0][0].approvalId).toBe("approval");
  expect(result.current.busy).toBe(true);
  const frame: Frame = { v:1, jobId:"job",seq:0,state:"completed",reason:null,rows:[],needsRefresh:false,
    summary:{total:1,written:1,failed:0,skipped:0,canceled:0,keptOriginal:0,outputBytes:1000,
      inputBytesWithOutput:2000,itemsPerSecond:1,elapsedMs:1000} };
  act(() => start.mock.calls[0][1](frame));
  expect(result.current.busy).toBe(false);
  expect(result.current.summary?.written).toBe(1);
  const notice = result.current.terminalNotice;
  expect(notice?.summary).toEqual(frame.summary);
  act(() => start.mock.calls[0][1]({ ...frame, seq: 1 }));
  expect(result.current.terminalNotice).toBe(notice);
  await act(async () => { await result.current.run(); });
  act(() => start.mock.calls[1][1](frame));
  expect(result.current.terminalNotice?.id).not.toBe(notice?.id);
  expect(result.current.terminalNotice?.summary).toEqual(frame.summary);
});


function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function setup() {
  const items = makeSamples().slice(0, 2).map(sample => sample.row);
  const page: QueuePage = { queueId: "q", revision: 3, totalCount: 2, matchedCount: 2, items, nextCursor: null, activeScanIds: [],
    counts: { all: 2, wait: 2, done: 0, fail: 0, warn: 0, byFormat: {} }, report: { duplicates: 0, denied: [], unsupported: [] }, defaultOutputPath: "out" };
  const destination: Destination = { folderPath: "out", folderId: null, replaceSource: false, collision: "number", preserveTree: false, pattern: "{name}" };
  const input = { queueId: "q", page, checked: new Set(items.map(row => row.id)), items, rules: builtinPresets[0].rules, destination,
    outputPath: "out", ask: vi.fn().mockResolvedValue(true), applyFrame: vi.fn(), refresh: vi.fn(async (): Promise<void | number> => {}), reportError: vi.fn() };
  const plan = vi.spyOn(backend, "planBatch").mockResolvedValue({ planId: "plan", targetCount: 2, outputFolderDisplay: "out",
    warnings: [], examples: [], conflicts: [], requiresReplaceApproval: false, requiresOverwriteConfirm: false });
  const start = vi.spyOn(backend, "startBatch").mockResolvedValue({ jobId: "job" });
  const retry = vi.spyOn(backend, "retryFailed").mockResolvedValue({ jobId: "retry" });
  vi.spyOn(backend, "ackProgress").mockResolvedValue();
  const hook = renderHook((props: typeof input) => useBatch(props), { initialProps: input });
  const failed: Row = { id: items[0].id, outcome: "failed", reason: "targetUnmet", inputBytes: 85, outputBytes: null,
    width: null, height: null, outputId: null, outputName: null, outputPath: null, minTriedBytes: 80 };
  const completed: Frame = { v: 1, jobId: "job", seq: 4, state: "completed", reason: null, needsRefresh: false, rows: [failed],
    summary: { total: 2, failed: 1, written: 1, skipped: 0, canceled: 0, keptOriginal: 0, inputBytesWithOutput: 95, outputBytes: 75, itemsPerSecond: 2, elapsedMs: 1000 } };
  return { ...hook, plan, start, retry, input, completed, failed };
}

it.each(["rules", "destination"] as const)("replans just the failed rows after %s changes", async field => {
  const { input, result, rerender, start, retry, completed, plan } = setup();
  await act(() => result.current.run());
  act(() => start.mock.calls[0][1](completed));
  const items = input.items.map((row, i) => ({ ...row, outcome: i === 0 ? "failed" as const : "written" as const }));
  const changed = { ...input, items, checked: new Set<string>() };
  if (field === "rules") changed.rules = builtinPresets[1].rules;
  else changed.destination = { ...input.destination, folderPath: "other" };
  rerender(changed);
  await act(() => result.current.retry());
  expect(plan.mock.lastCall![0]).toEqual({ queueId: "q", expectedRevision: 3, ids: [items[0].id], rules: changed.rules, destination: changed.destination });
  expect(start).toHaveBeenCalledTimes(2);
  expect(retry).not.toHaveBeenCalled();
  expect(result.current.minTriedById).toEqual({});
});

it("keeps the terminal state during retry approval and restores it silently on cancellation", async () => {
  const { input, result, rerender, start, retry, completed, failed } = setup();
  await act(() => result.current.run());
  act(() => start.mock.calls[0][1](completed));
  rerender({ ...input, items: input.items.map(row => row.id === failed.id ? { ...row, outcome: "failed" } : row) });
  const approval = deferred<{ jobId: string }>();
  retry.mockReturnValueOnce(approval.promise);
  let pending!: Promise<void>;
  act(() => { pending = result.current.retry(); void result.current.retry(); void result.current.run(); });
  expect(retry).toHaveBeenCalledTimes(1);
  expect(result.current.planning).toBe(true);
  expect(result.current.busy).toBe(false);
  expect(result.current.jobState).toBe("completed");
  await act(async () => { approval.reject({ code: "canceled" }); await pending; });
  expect(result.current.planning).toBe(false);
  expect(result.current.summary).toEqual(completed.summary);
  expect(result.current.minTriedById).toEqual({ [failed.id]: 80 });
  expect(input.reportError).not.toHaveBeenCalled();
});

it("merges progress refreshes and schedules one terminal refresh behind any active request", async () => {
  vi.useFakeTimers();
  const { input, result, start, completed, failed } = setup();
  const inFlight = deferred<void>();
  input.refresh.mockReturnValueOnce(inFlight.promise);
  await act(() => result.current.run());
  const emit = start.mock.calls[0][1];
  act(() => emit({ ...completed, seq: 0, state: "blocked", reason: "diskFull", needsRefresh: true }));
  expect(result.current.blockedReason).toBe("diskFull");
  expect(result.current.minTriedById[failed.id]).toBe(80);
  act(() => emit({ ...completed, seq: 1, state: "running", rows: [], needsRefresh: true }));
  expect(result.current.blockedReason).toBeNull();
  await act(async () => { inFlight.resolve(); await vi.advanceTimersByTimeAsync(499); });
  expect(input.refresh).toHaveBeenCalledTimes(1);
  const inFlight2 = deferred<void>();
  input.refresh.mockReturnValueOnce(inFlight2.promise);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(input.refresh).toHaveBeenCalledTimes(2);
  act(() => { emit(completed); emit({ ...completed, seq: 5 }); });
  expect(input.refresh).toHaveBeenCalledTimes(2);
  await act(async () => { inFlight2.resolve(); await vi.advanceTimersByTimeAsync(0); });
  expect(input.refresh).toHaveBeenCalledTimes(3);
  act(() => result.current.resetBatch());
  expect(result.current.minTriedById).toEqual({});
  expect(result.current.summary).toBeNull();
});

it("unsubscribes after cancellation finishes and falls back to the permitted close operation", async () => {
  mode.native = true;
  const stop = vi.fn(), close = vi.fn().mockResolvedValue(undefined), destroy = vi.fn().mockRejectedValue("permission");
  const subscribe = vi.fn().mockResolvedValue(stop);
  vi.mocked(getCurrentWindow).mockReturnValue({ onCloseRequested: subscribe, close, destroy } as unknown as ReturnType<typeof getCurrentWindow>);
  const { input, result, start, completed } = setup();
  const cancel = vi.spyOn(backend, "controlJob").mockResolvedValue({ state: "canceling", reason: null });
  await act(() => result.current.run());
  const event = { preventDefault: vi.fn() };
  await act(async () => { await Promise.all([subscribe.mock.calls[0][0](event), subscribe.mock.calls[0][0](event)]); });
  expect(input.ask).toHaveBeenCalledTimes(1);
  expect(input.ask.mock.calls[0][3]).toEqual({ danger: true, cancelLabel: "계속 작업" });
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(close).not.toHaveBeenCalled();
  await act(async () => start.mock.calls[0][1]({ ...completed, state: "canceled" }));
  expect(stop.mock.invocationCallOrder[0]).toBeLessThan(destroy.mock.invocationCallOrder[0]);
  expect(close).toHaveBeenCalledOnce();
});

it("avoids building a comparison from an already replaced native source", async () => {
  vi.useFakeTimers();
  mode.native = true;
  const preview = vi.spyOn(backend, "getPreview");
  const selected = makeSamples()[0].row;
  const { result } = renderHook(() => usePreview("q", selected, builtinPresets[0].rules, true, true));
  await act(() => vi.advanceTimersByTimeAsync(300));
  expect(preview).not.toHaveBeenCalled();
  expect(result.current.previewLoading).toBe(false);
  expect(result.current.previewError).toBeTruthy();
});

it("installs the native close listener before starting and cancels a pending start as soon as its ID arrives", async () => {
  mode.native = true;
  const registration = deferred<() => void>();
  const subscribe = vi.fn(() => registration.promise);
  const stop = vi.fn(), destroy = vi.fn().mockResolvedValue(undefined);
  vi.mocked(getCurrentWindow).mockReturnValue({ onCloseRequested: subscribe, destroy } as unknown as ReturnType<typeof getCurrentWindow>);
  const { result, start, plan, completed } = setup();
  const response = deferred<{ jobId: string }>();
  start.mockReturnValueOnce(response.promise);
  const cancel = vi.spyOn(backend, "controlJob").mockResolvedValue({ state: "canceling", reason: null });
  let running!: Promise<void>;
  act(() => { running = result.current.run(); });
  expect(subscribe).toHaveBeenCalledOnce();
  expect(plan).not.toHaveBeenCalled();
  await act(async () => { registration.resolve(stop); });
  expect(start).toHaveBeenCalledOnce();
  const event = { preventDefault: vi.fn() };
  const handler = vi.mocked(getCurrentWindow().onCloseRequested).mock.calls[0][0];
  await act(async () => handler(event as unknown as Parameters<typeof handler>[0]));
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(destroy).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
  await act(async () => { response.resolve({ jobId: "job" }); await running; });
  expect(cancel).toHaveBeenCalledWith("job", "cancel");
  await act(async () => start.mock.calls[0][1]({ ...completed, state: "canceled" }));
  expect(stop).toHaveBeenCalledOnce();
  expect(destroy).toHaveBeenCalledOnce();
});

it("waits behind active progress and terminal refreshes before replanning a failed row", async () => {
  const { result, input, start, plan, completed, failed, rerender } = setup();
  const progress = deferred<void>(), terminal = deferred<number>();
  input.refresh.mockReturnValueOnce(progress.promise).mockReturnValueOnce(terminal.promise);
  await act(() => result.current.run());
  const send = start.mock.calls[0][1];
  act(() => {
    send({ ...completed, seq: 0, state: "running", rows: [], needsRefresh: true });
    send(completed);
  });
  rerender({ ...input, rules: builtinPresets[1].rules, items: input.items.map(row => row.id === failed.id ? { ...row, outcome: "failed" } : row) });
  let pending!: Promise<void>;
  act(() => { pending = result.current.retry(); });
  expect(plan).toHaveBeenCalledTimes(1);
  await act(async () => { progress.resolve(); });
  expect(input.refresh).toHaveBeenCalledTimes(2);
  expect(plan).toHaveBeenCalledTimes(1);
  await act(async () => { terminal.resolve(17); await pending; });
  expect(plan.mock.lastCall![0]).toMatchObject({ expectedRevision: 17, ids: [failed.id] });
});

it("evicts an expired replacement preview without reporting it as final or recompressing the source", async () => {
  mode.native = true;
  vi.useFakeTimers();
  const selected = makeSamples()[0].row, rules = builtinPresets[0].rules;
  const ref = { url: "http://imgbatch.localhost/image/p", width: 10, height: 10, rev: 1 };
  const get = vi.spyOn(backend, "getPreview").mockResolvedValue({ before: ref, after: ref, isFinal: true, rev: 1,
    estimate: { id: selected.id, width: 10, height: 10, outputFormat: "webp", estimatedBytes: 10, predicted: "write", qualityUsed: 82, note: null } });
  const decode = vi.fn().mockRejectedValue(Error("404"));
  vi.stubGlobal("Image", class { decode = decode; });
  try {
    const { result, rerender } = renderHook(({ open, final }) => usePreview("q", open ? selected : null, rules, final, final),
      { initialProps: { open: true, final: false } });
    await act(() => vi.advanceTimersByTimeAsync(250));
    expect(result.current.preview).toBeTruthy();
    rerender({ open: true, final: true });
    expect(result.current.previewFinal).toBe(false);
    await act(async () => {});
    expect(result.current.previewError).toBeTruthy();
    expect(result.current.preview).toBeNull();
    rerender({ open: false, final: true });
    rerender({ open: true, final: true });
    expect(decode).toHaveBeenCalledOnce();
    expect(get).toHaveBeenCalledOnce();
    expect(result.current.previewFinal).toBe(false);
  } finally { vi.unstubAllGlobals(); }
});

it("carries destructive styling and a custom cancel label into the pending question", async () => {
  const { result } = renderHook(() => useConfirmation());
  let answer!: Promise<boolean>;
  act(() => { answer = result.current.ask("변환을 취소할까요?", "본문", "변환 중지", { danger: true, cancelLabel: "계속 변환" }); });
  expect(result.current.question).toEqual({ title: "변환을 취소할까요?", message: "본문", confirmLabel: "변환 중지", danger: true, cancelLabel: "계속 변환" });
  act(() => result.current.answer(false));
  await expect(answer).resolves.toBe(false);
  act(() => { answer = result.current.ask("t", "m"); });
  expect(result.current.question).toEqual({ title: "t", message: "m", confirmLabel: undefined });
  act(() => result.current.answer(true));
  await expect(answer).resolves.toBe(true);
});

it("shows the preview made before a batch again without converting it twice, unless its images expired", async () => {
  mode.native = true;
  vi.useFakeTimers();
  const selected = makeSamples()[0].row, rules = builtinPresets[0].rules;
  const ref = { url: "http://imgbatch.localhost/preview/p", width: 10, height: 10, rev: 1 };
  const get = vi.spyOn(backend, "getPreview").mockImplementation(async (_queue, id, _rules, rev) => ({ before: ref, after: ref, isFinal: true, rev,
    estimate: { id, width: 10, height: 10, outputFormat: "webp", estimatedBytes: 10, predicted: "write", qualityUsed: 82, note: null } }));
  const decode = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("Image", class { decode = decode; });
  try {
    const { result, rerender } = renderHook(({ final, version, row, config }) => usePreview("q", row, config, final, false, undefined, version),
      { initialProps: { final: false, version: "v1", row: selected, config: rules } });
    const settle = () => act(() => vi.advanceTimersByTimeAsync(300));
    await settle();
    expect(get).toHaveBeenCalledTimes(1);
    // Reordering the fields would make a saved result look like an estimate.
    expect(JSON.stringify(get.mock.calls[0][2])).toBe(JSON.stringify(rules));
    // Progress updates replace the row and may replace equal rules.
    rerender({ final: false, version: "v1", row: { ...selected, outputBytes: 10 }, config: structuredClone(rules) });
    await settle();
    expect(get).toHaveBeenCalledTimes(1);
    rerender({ final: true, version: "v1", row: selected, config: rules });
    await settle();
    expect(get).toHaveBeenCalledTimes(1);
    expect(result.current.previewFinal).toBe(true);
    expect(result.current.previewLoading).toBe(false);
    rerender({ final: true, version: "v2", row: selected, config: rules });
    await settle();
    expect(get).toHaveBeenCalledTimes(2);
    decode.mockRejectedValue(new Error("404"));
    rerender({ final: false, version: "v1", row: selected, config: rules });
    await settle();
    rerender({ final: true, version: "v1", row: selected, config: rules });
    await settle();
    expect(get).toHaveBeenCalledTimes(4);
    expect(result.current.preview).toBeTruthy();
  } finally { vi.unstubAllGlobals(); }
});
