import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { builtinPresets } from "./lib/presets";
import type { ApiError, Estimate } from "./lib/types";

vi.mock("./lib/backend", async () => {
  const { createMockBackend } = await import("./lib/mockBackend");
  return { backend: createMockBackend({ estimateFailures: ["sample-4"] }), isNative: false };
});
import { backend } from "./lib/backend";
import { makeSamples } from "./lib/mockImages";
import { useWorkspaceController } from "./workbench";
import { countRows, filterRows, useQueue, estimateErrorText, mergeEstimateFrame, useEstimates, writtenFormat } from "./useQueue";

afterEach(() => vi.restoreAllMocks());

const row = (id: string): Estimate => ({ id, width: 100, height: 80, outputFormat: "jpeg", estimatedBytes: 900,
  predicted: "write", qualityUsed: 82, note: null });
const failure = (itemId: string | null): ApiError => ({ code: "memoryLimit", message: "", retryable: false, itemId });

it("records per-item estimate errors and clears them when the item later estimates successfully", () => {
  let state = mergeEstimateFrame({ estimates: {}, estimateErrors: {} }, { rows: [row("a")], errors: [failure("b"), failure(null)] });
  expect(Object.keys(state.estimates)).toEqual(["a"]);
  expect(Object.keys(state.estimateErrors)).toEqual(["b"]);
  expect(estimateErrorText(state.estimateErrors.b)).toBe("이미지 처리에 필요한 메모리가 한도를 초과합니다.");
  state = mergeEstimateFrame(state, { rows: [row("b")] });
  expect(state.estimateErrors).toEqual({});
  expect(Object.keys(state.estimates).sort()).toEqual(["a", "b"]);
  state = mergeEstimateFrame(state, { rows: [], errors: [failure("a")] });
  expect(Object.keys(state.estimates)).toEqual(["b"]);
  const unchanged = mergeEstimateFrame(state, { rows: [] });
  expect(unchanged).toBe(state);
});

it("groups a queued item whose estimate failed under 확인 필요", async () => {
  const page = await backend.listInputs({ queueId: "q", query: "", sort: { by: "order", dir: "asc" },
    filter: { states: [], formats: [] }, offset: 0, limit: 5 });
  const counts = countRows(page.items, {}, { "sample-4": failure("sample-4") });
  expect(counts.warn).toBe(1);
  expect(counts.wait).toBe(4);
});

it("receives errors from estimate frames and resets them when a new estimate starts", async () => {
  const { queueId } = await backend.openQueue();
  const ids = ["sample-3", "sample-4", "sample-5"];
  const report = vi.fn();
  const { result, rerender } = renderHook(({ rules }) => useEstimates(queueId, ids, rules, false, report),
    { initialProps: { rules: builtinPresets[0].rules } });
  await waitFor(() => expect(result.current.estimateErrors["sample-4"]?.code).toBe("memoryLimit"));
  expect(result.current.estimateErrors["sample-4"].message).toContain("메모리");
  expect(Object.keys(result.current.estimates).sort()).toEqual(["sample-3", "sample-5"]);
  rerender({ rules: builtinPresets[1].rules });
  expect(result.current.estimateErrors).toEqual({});
  await waitFor(() => expect(result.current.estimateErrors["sample-4"]).toBeTruthy());
  expect(report).not.toHaveBeenCalled();
});

it("preserves estimates and failures for unchanged rules and requests only missing IDs", async () => {
  const { queueId } = await backend.openQueue();
  const estimate = vi.spyOn(backend, "estimateItems");
  const report = vi.fn();
  const rules = builtinPresets[0].rules;
  const { result, rerender } = renderHook(({ ids, config }) => useEstimates(queueId, ids, config, false, report),
    { initialProps: { ids: ["sample-3", "sample-4"], config: rules } });
  await waitFor(() => expect(result.current.estimateErrors["sample-4"]).toBeDefined());
  const first = result.current.estimates["sample-3"];
  const error = result.current.estimateErrors["sample-4"];
  rerender({ ids: ["sample-3", "sample-5"], config: { ...structuredClone(rules), format: rules.format } });
  expect(result.current.estimates["sample-3"]).toBe(first);
  await waitFor(() => expect(result.current.estimates["sample-5"]).toBeDefined());
  rerender({ ids: ["sample-4"], config: rules });
  expect(result.current.estimateErrors["sample-4"]).toBe(error);
  expect(estimate.mock.calls.map(([args]) => args.ids)).toEqual([["sample-3", "sample-4"], ["sample-5"]]);
});

it.each(["ko", "en", "ja", "zh-CN"] as const)("sorts file names in the active %s locale", locale => {
  const names = ["張2", "安10", "沈", "安2", "阿", "A2", "a1", "강"];
  const items = names.map(displayName => ({ ...makeSamples()[0].row, displayName }));
  const sorted = filterRows(items, "", "all", "", { by: "name", dir: "asc" }, {}, {}, locale);
  expect(sorted.map(row => row.displayName)).toEqual(names.sort(new Intl.Collator(locale, { numeric: true, sensitivity: "base" }).compare));
});

it("discards mixed revisions and restarts paging from offset zero", async () => {
  const page = await backend.listInputs({ queueId: "q", query: "", sort: { by: "order", dir: "asc" },
    filter: { states: [], formats: [] }, offset: 0, limit: 2 });
  const [a, b] = page.items;
  const first = { ...page, matchedCount: 2, items: [a], nextCursor: "1" };
  const second = { ...first, revision: 2, items: [b], nextCursor: null };
  const list = vi.spyOn(backend, "listInputs").mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    .mockResolvedValueOnce({ ...first, revision: 2, items: [b] }).mockResolvedValueOnce({ ...second, items: [a] });
  const report = vi.fn();
  const { result } = renderHook(() => useQueue("q", report));
  await waitFor(() => expect(result.current.page?.revision).toBe(2));
  expect(list.mock.calls.map(([params]) => params.offset)).toEqual([0, 1, 0, 1]);
  expect(result.current.items.map(row => row.id)).toEqual([b.id, a.id]);
  expect(report).not.toHaveBeenCalled();
});

it("invalidates changed and deleted sources while retaining unchecked rows still in the queue", async () => {
  const { queueId } = await backend.openQueue();
  const estimate = vi.spyOn(backend, "estimateItems");
  const report = vi.fn(), rules = builtinPresets[0].rules;
  const initialProps = { ids: ["sample-3", "sample-4", "sample-5"], versions: new Map([["sample-3", "v1"], ["sample-4", "v1"], ["sample-5", "v1"]]) };
  const { result, rerender } = renderHook(({ ids, versions }) => useEstimates(queueId, ids, rules, false, report, null, versions), { initialProps });
  await waitFor(() => expect(result.current.estimateErrors["sample-4"]).toBeDefined());
  const retained = result.current.estimates["sample-5"];
  rerender({ ids: ["sample-3"], versions: new Map([["sample-3", "v2"], ["sample-5", "v1"]]) });
  expect(result.current.estimates["sample-3"]).toBeUndefined();
  expect(result.current.estimateErrors["sample-4"]).toBeUndefined();
  expect(result.current.estimates["sample-5"]).toBe(retained);
  await waitFor(() => expect(result.current.estimates["sample-3"]).toBeDefined());
  expect(estimate.mock.calls.map(([p]) => p.ids)).toEqual([initialProps.ids, ["sample-3"]]);
  rerender({ ids: [], versions: new Map() });
  expect(result.current).toEqual({ estimates: {}, estimateErrors: {} });
});

it("marks capped scan exclusions while leaving smaller counts exact", async () => {
  const { result } = renderHook(useWorkspaceController);
  await waitFor(() => expect(result.current.page).toBeTruthy());
  const issue = { displayName: "photo", code: "accessDenied" };
  await act(() => result.current.scan(async () => ({ scanId: "scan", added: 0,
    report: { denied: Array(500).fill(issue), unsupported: Array(499).fill(issue), duplicates: 0 } })));
  expect(result.current.notice).toContain(result.current.t("scan.denied", { n: "500+" }));
  expect(result.current.notice).toContain(result.current.t("scan.unsupported", { n: 499 }));
});

it("ignores a queue that keeps changing while a scan is running but reports it afterwards", async () => {
  vi.useFakeTimers();
  try {
    const { result } = renderHook(useWorkspaceController);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const list = vi.spyOn(backend, "listInputs").mockRejectedValue({ code: "staleRevision" });
    let finish!: () => void;
    const scan = new Promise<null>(resolve => { finish = () => resolve(null); });
    let done!: Promise<void>;
    act(() => { done = result.current.scan(() => scan); });
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    expect(list).toHaveBeenCalledTimes(2);
    expect(result.current.notice).toBe("");
    await act(async () => { finish(); await done; });
    await act(() => result.current.scan(async () => ({ scanId: "s", added: 1, report: { denied: [], unsupported: [], duplicates: 0 } })));
    expect(result.current.notice).not.toBe("");
  } finally { vi.useRealTimers(); }
});

it("derives the written format from a progress row", () => {
  expect(writtenFormat({ outputBytes: 10, outputName: "a.b.JPG" })).toBe("jpeg");
  expect(writtenFormat({ outputBytes: 10, outputName: "a.webp" })).toBe("webp");
  expect(writtenFormat({ outputBytes: null, outputName: "a.webp" })).toBeNull();
  expect(writtenFormat({ outputBytes: 10, outputName: null })).toBeNull();
});

it("neither serializes nor requests estimates while a batch is running", async () => {
  const { queueId } = await backend.openQueue();
  const estimate = vi.spyOn(backend, "estimateItems");
  const ids = ["sample-3"];
  const serialize = vi.fn(() => ids);
  const watched = Object.assign([...ids], { toJSON: serialize });
  const { rerender, result } = renderHook(({ busy }) => useEstimates(queueId, watched, builtinPresets[0].rules, busy, vi.fn()),
    { initialProps: { busy: true } });
  expect(serialize).not.toHaveBeenCalled();
  expect(estimate).not.toHaveBeenCalled();
  rerender({ busy: false });
  await waitFor(() => expect(result.current.estimates["sample-3"]).toBeDefined());
});

it("keeps the context value and its actions while nothing changed", async () => {
  const { result, rerender } = renderHook(useWorkspaceController);
  // Every estimate has to be in: one that arrives later is a real change.
  await waitFor(() => expect(Object.keys({ ...result.current.estimates, ...result.current.estimateErrors })).toHaveLength(18), { timeout: 5000 });
  const settled = result.current;
  rerender();
  expect(result.current).toBe(settled);
  act(() => result.current.setQuery("no such photo"));
  expect(result.current).not.toBe(settled);
  expect(result.current.visibleItems).toEqual([]);
  expect([result.current.run, result.current.toggle, result.current.pick]).toEqual([settled.run, settled.toggle, settled.pick]);
  expect(result.current.totals).toBe(settled.totals);
});
