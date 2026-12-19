import { afterEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { describeReason } from "../lib/i18n";
import type { ApiError, Estimate, QueueItem, Summary } from "../lib/types";
import { builtinPresets } from "../lib/presets";
import { QueueTable } from "./QueueTable";
import { queueTotals } from "./queueTotals";

const item: QueueItem = {
  id: "photo", displayName: "상품.jpg", relativeDir: "", format: "jpeg", bytes: 50_000,
  width: 4000, height: 3000, hasAlpha: false, hasExif: false, outcome: "written", reason: null,
  outputBytes: 10_000, outputWidth: 1200, outputHeight: 900, outputName: "상품.webp", outputFormat: "webp", thumb: null,
};
const summary: Summary = {
  total: 1, written: 1, keptOriginal: 0, skipped: 0, failed: 0, canceled: 0,
  inputBytesWithOutput: item.bytes, outputBytes: 10_000, elapsedMs: 200, itemsPerSecond: 5,
};
const estimate: Estimate = {
  id: item.id, width: 860, height: 645, outputFormat: "jpeg", estimatedBytes: 4000,
  predicted: "write", qualityUsed: 85, note: null,
};
const state = {
  items: [item], visibleItems: [item], estimates: {} as Record<string, Estimate>, estimateErrors: {} as Record<string, ApiError>, selectedId: item.id,
  checked: new Set([item.id]), sort: { by: "order", dir: "asc" }, view: "table", rules: builtinPresets[1].rules,
  isPreviousResult: (_item: QueueItem) => true, hasPreviousResults: true, busy: false, summary: summary as Summary | null,
  toggleVisible: () => {}, toggle: () => {}, select: () => {},
  minTriedById: {} as Record<string, number>, removeChecked: vi.fn(), planning: false,
};
vi.mock("../workbench", () => ({ useWorkbench: () => ({ ...state, totals: queueTotals(state) }) }));
afterEach(cleanup);

it("썸네일을 300ms·900ms 후 재시도하고 세 번째 실패는 플레이스홀더로 표시한다", () => {
  vi.useFakeTimers();
  const url = "http://imgbatch.localhost/thumb/photo?rev=1";
  const originalRows = state.visibleItems;
  state.visibleItems = [{ ...item, thumb: { url, rev: 1, width: 160, height: 100 } }];
  try {
    const { container } = render(<QueueTable />);
    const img = container.querySelector("img")!;
    for (const [index, delay] of [300, 900].entries()) {
      const last = img.src;
      fireEvent.error(img);
      act(() => vi.advanceTimersByTime(delay - 1));
      expect(img.src).toBe(last);
      act(() => vi.advanceTimersByTime(1));
      expect(img.src).toBe(url + "&retry=" + (index + 1));
    }
    fireEvent.error(img);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".wb-thumbnail-empty")).toBeTruthy();
  } finally { state.visibleItems = originalRows; vi.useRealTimers(); }
});

it("건너뜀 행의 접근성 설명과 툴팁에 사유와 최저 시도 용량을 표시하고 Delete로 체크 항목을 제거한다", () => {
  const snapshot = { ...state };
  const failed = { ...item, outcome: "skipped" as const, reason: "targetUnmet" };
  Object.assign(state, { items: [failed], visibleItems: [failed], isPreviousResult: () => false, minTriedById: { photo: 18_000 } });
  try {
    const { rerender } = render(<QueueTable />);
    const detail = describeReason("targetUnmet") + " · 최저 시도 18 KB";
    expect(screen.getByTitle(detail).textContent).toContain(detail);
    fireEvent.keyDown(screen.getByRole("row", { selected: true }).querySelector("input")!, { key: "Delete" });
    expect(state.removeChecked).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole("grid"), { key: "Delete" });
    expect(state.removeChecked).toHaveBeenCalledOnce();
    state.planning = true;
    rerender(<QueueTable />);
    fireEvent.keyDown(screen.getByRole("grid"), { key: "Delete" });
    expect(state.removeChecked).toHaveBeenCalledOnce();
    state.planning = false;
    state.visibleItems = [];
    rerender(<QueueTable />);
    fireEvent.keyDown(screen.getByRole("button", { name: "필터 지우기" }), { key: "Delete" });
    expect(state.removeChecked).toHaveBeenCalledOnce();
  } finally { Object.assign(state, snapshot); }
});

it.each(["table", "tiles"])("%s 보기에서 이전 출력과 현재 규칙으로 계산한 크기·용량을 구분한다", view => {
  state.view = view;
  state.estimates = {};
  const { rerender } = render(<QueueTable />);
  const row = screen.getByRole("row", { selected: true });
  expect(within(row).getByTitle("이전 설정으로 저장됨")).toBeTruthy();
  expect(row.textContent).toContain("860×645");
  expect(row.textContent).not.toContain("1200×900");
  expect(row.textContent).not.toContain("10 KB");
  expect(screen.getByText("예상 · 0/1장 기준")).toBeTruthy();
  state.estimates = { [item.id]: estimate };
  rerender(<QueueTable />);
  expect(row.textContent).toContain("4 KB");
  expect(screen.getByText("예상 · 1/1장 기준")).toBeTruthy();
});

it("설정이 혼합된 체크 항목의 실제·예상 바이트와 표본 수를 함께 합산한다", () => {
  const second = { ...item, id: "second" };
  const pending = { ...item, id: "third", outcome: "queued" as const, outputBytes: null };
  const total = queueTotals({ ...state, items: [item, second, pending], checked: new Set([item.id, second.id, pending.id]),
    isPreviousResult: row => row.id === item.id, estimates: { [item.id]: estimate } });
  expect(total).toEqual({ actual: null, input: 100_000, output: 14_000, measured: 2, failed: 0 });
  expect(queueTotals({ ...state, hasPreviousResults: false }).actual).toBe(summary);
});

it.each(["table", "tiles"])("%s 보기에서 예상 실패를 표시하고 합계에서 제외한 뒤 성공하면 지운다", view => {
  const queued = { ...item, outcome: "queued" as const, outputBytes: null, outputWidth: null, outputHeight: null };
  const message = "이미지 처리에 필요한 메모리가 한도를 초과합니다.";
  Object.assign(state, { view, items: [queued], visibleItems: [queued], isPreviousResult: () => false, hasPreviousResults: false,
    summary: null, estimates: {}, estimateErrors: { [item.id]: { code: "memoryLimit", message, retryable: false, itemId: item.id } } });
  const { rerender } = render(<QueueTable />);
  const row = screen.getByRole("row", { selected: true });
  // The cell keeps to a warn icon and a short word; the reason is in the tooltip and the screen-reader text.
  const failed = row.querySelector<HTMLElement>(".wb-estimate-error")!;
  expect(failed.getAttribute("title")).toBe(message);
  expect(failed.querySelector("svg")).toBeTruthy();
  expect(within(failed).getByText("실패").getAttribute("aria-hidden")).toBe("true");
  expect(failed.querySelector(".sr")!.textContent).toBe("예상 실패: " + message);
  expect(within(row).getByText("확인 필요").closest("[title]")?.getAttribute("title")).toBe(message);
  expect(screen.getByText("예상 · 0/1장 기준 · 예상 실패 1장")).toBeTruthy();
  expect(queueTotals(state)).toEqual({ actual: null, measured: 0, failed: 1, input: 0, output: 0 });
  Object.assign(state, { estimates: { [item.id]: estimate }, estimateErrors: {} });
  rerender(<QueueTable />);
  expect(row.querySelector(".wb-estimate-error")).toBeNull();
  expect(row.textContent).toContain("4 KB");
  expect(screen.getByText("예상 · 1/1장 기준")).toBeTruthy();
  Object.assign(state, { items: [item], visibleItems: [item], isPreviousResult: () => true, hasPreviousResults: true, summary, estimates: {}, estimateErrors: {} });
});

it.each(["table", "tiles"])("%s 보기에서 실패 행은 is-failed와 경고 아이콘으로, 이전 결과 행은 표시하지 않는다", view => {
  const snapshot = { ...state };
  const failedItem = { ...item, outcome: "failed" as const, reason: "inUse", outputBytes: null };
  Object.assign(state, { view, items: [failedItem], visibleItems: [failedItem], isPreviousResult: () => false });
  try {
    const { rerender } = render(<QueueTable />);
    const row = screen.getByRole("row", { selected: true });
    expect(row.classList.contains("is-failed")).toBe(true);
    const status = row.querySelector(".wb-outcome.state-failed")!;
    expect(status.querySelector("svg")).toBeTruthy();
    expect(status.querySelector("i")).toBeNull();
    expect(status.textContent).toContain("실패");
    state.isPreviousResult = () => true;
    rerender(<QueueTable />);
    expect(screen.getByRole("row", { selected: true }).classList.contains("is-failed")).toBe(false);
  } finally { Object.assign(state, snapshot); }
});

it("스크롤은 행 경계를 넘을 때만 그리는 범위를 바꾼다", () => {
  const snapshot = { ...state };
  const rows = Array.from({ length: 500 }, (_, i) => ({ ...item, id: "row-" + i, displayName: i + ".jpg" }));
  let renders = 0;
  Object.assign(state, { view: "table", items: rows, visibleItems: rows, selectedId: "row-0",
    isPreviousResult: (row: QueueItem) => { if (row.id === "row-99") renders++; return false; } });
  try {
    const { container } = render(<QueueTable />);
    const scroll = container.querySelector(".wb-grid-scroll")!;
    const to = (top: number) => { renders = 0; fireEvent.scroll(scroll, { target: { scrollTop: top } }); return renders; };
    const shown = () => Array.from(container.querySelectorAll('[id^="queue-row-"]'), row => Number(row.id.slice(14)));
    to(34 * 100);
    // The viewport is 680px (20 rows); four more are kept on both sides.
    expect([shown()[0], shown().at(-1)]).toEqual([96, 124]);
    const unchanged = to(34 * 100);
    expect(to(34 * 100 + 33)).toBe(unchanged);
    expect(to(34 * 101)).toBeGreaterThan(unchanged);
    expect(shown()[0]).toBe(97);
    // Even the last pixel of a row keeps the bottom of the viewport covered.
    to(34 * 101 + 33);
    expect(shown().at(-1)! * 34).toBeGreaterThan(34 * 101 + 33 + 680);
  } finally { Object.assign(state, snapshot); }
});

it("배치가 끝나면 자리표시자로 바뀐 썸네일을 다시 요청한다", () => {
  vi.useFakeTimers();
  const snapshot = { ...state };
  const url = "http://imgbatch.localhost/thumb/photo?rev=1";
  Object.assign(state, { view: "table", busy: true, visibleItems: [{ ...item, thumb: { url, rev: 1, width: 160, height: 100 } }] });
  try {
    const { container, rerender } = render(<QueueTable />);
    const fail = () => { fireEvent.error(container.querySelector("img")!); act(() => vi.advanceTimersByTime(900)); };
    expect(container.querySelector("img")!.getAttribute("decoding")).toBe("async");
    fail(); fail(); fail();
    expect(container.querySelector("img")).toBeNull();
    rerender(<QueueTable />);
    expect(container.querySelector("img")).toBeNull();
    state.busy = false;
    rerender(<QueueTable />);
    expect(container.querySelector("img")!.src).toBe(url + "&retry=3");
    fail();
    expect(container.querySelector("img")!.src).toBe(url + "&retry=4");
    fail(); fail();
    expect(container.querySelector("img")).toBeNull();
  } finally { Object.assign(state, snapshot); vi.useRealTimers(); }
});
