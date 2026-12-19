import { act, render, renderHook, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { backend } from "./lib/backend";
import type { Frame } from "./lib/types";
import { describeReason, koT } from "./lib/i18n";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createMockBackend, readOnlyError } from "./lib/mockBackend";
import { useAppearance } from "./usePreferences";
import { readInitialAppearance } from "./appearance";
import { useWorkspaceController, WorkbenchContext } from "./workbench";
import { Inspector } from "./components/Inspector";

vi.mock("./lib/backend", async () => {
  const { createMockBackend } = await import("./lib/mockBackend");
  return { backend: createMockBackend({ empty: true }), isNative: false, importBrowserFiles: vi.fn() };
});
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: vi.fn() }));
import App, { readOnlyMessage } from "./App";

beforeEach(() => {
  Object.assign(backend, createMockBackend({ empty: true }));
  localStorage.clear();
});

async function openWorkbench() {
  await act(async () => { render(<App />); });
}

it("다중 폴더의 저장 위치와 유효한 규칙이 준비될 때까지 실행과 단축키를 막는다", async () => {
  const api = createMockBackend();
  Object.assign(backend, api);
  vi.spyOn(backend, "listInputs").mockImplementation(async args => ({ ...await api.listInputs(args), defaultOutputPath: null }));
  const plan = vi.spyOn(backend, "planBatch");
  await openWorkbench();
  const run = await screen.findByRole<HTMLButtonElement>("button", { name: "18장 일괄 변환" });
  expect(run.disabled).toBe(true);
  expect(screen.getByText("출력 폴더를 먼저 선택하세요")).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "출력 규칙" }));
  expect(screen.queryByText("원본 폴더 아래 output")).toBeNull();
  fireEvent.keyDown(document.body, { key: "Enter", ctrlKey: true });
  expect(plan).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "저장 폴더 선택" }));
  await waitFor(() => expect(run.disabled).toBe(false));
  const pattern = screen.getByLabelText("파일명 패턴");
  fireEvent.change(pattern, { target: { value: "{unknown}" } });
  fireEvent.keyDown(document.body, { key: "Enter", ctrlKey: true });
  expect(run.disabled).toBe(true);
  expect(plan).not.toHaveBeenCalled();
  expect(screen.getByText("원본 보호")).toBeTruthy();
  fireEvent.click(screen.getByRole("combobox", { name: "이름 충돌" }));
  fireEvent.click(screen.getByRole("option", { name: "기존 결과 덮어쓰기" }));
  expect(screen.getByText("기존 파일 덮어쓰기")).toBeTruthy();
  fireEvent.click(screen.getByLabelText("원본 교체"));
  expect((pattern as HTMLInputElement).value).toBe("{name}_compressed");
  expect(run.disabled).toBe(false);
  expect(screen.getByText("원본 교체 예정")).toBeTruthy();
  for (const control of [pattern, screen.getByLabelText("이름 충돌"), screen.getByLabelText("하위 폴더 구조 유지"), screen.getByRole("button", { name: "변경" })]) {
    expect(control.matches(":disabled")).toBe(true);
  }
  expect(document.querySelector(".ins-example")).toBeNull();
  expect(screen.queryByRole("button", { name: "실행 옵션" })).toBeNull();
  await act(async () => { fireEvent.keyDown(document.body, { key: "Enter", ctrlKey: true }); });
  expect(plan).toHaveBeenCalledWith(expect.objectContaining({
    destination: expect.objectContaining({ pattern: "{name}_compressed", replaceSource: true }),
  }));
});

it("숫자 편집값과 열린 다운로드 대화상자를 확인한 뒤 배경 단축키를 처리한다", async () => {
  Object.assign(backend, createMockBackend());
  const plan = vi.spyOn(backend, "planBatch").mockRejectedValue(new Error("계획 확인"));
  vi.spyOn(backend, "pickInputs").mockRejectedValue(new Error("입력 알림"));
  await openWorkbench();
  const input = screen.getByRole<HTMLInputElement>("spinbutton", { name: "길이" });
  input.focus();
  for (const value of ["", "0"]) {
    fireEvent.change(input, { target: { value } });
    expect(input.dataset.invalidDraft).toBe("true");
    fireEvent.keyDown(input, { key: "Enter", ctrlKey: true });
  }
  expect(plan).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "900" } });
  expect(input.dataset.invalidDraft).toBeUndefined();
  fireEvent.click(screen.getByTitle(/Ctrl\+O/i));
  expect(await screen.findByRole("alert")).toBeTruthy();
  const dialog = document.createElement("dialog");
  const button = document.createElement("button");
  dialog.append(button);
  dialog.open = true;
  document.body.append(dialog);
  try {
    button.focus();
    fireEvent.keyDown(button, { key: "Enter", ctrlKey: true });
    fireEvent.keyDown(button, { key: "Escape" });
    expect(plan).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("입력 알림");
  } finally { dialog.remove(); }
  await act(async () => { fireEvent.keyDown(input, { key: "Enter", ctrlKey: true }); });
  expect(plan).toHaveBeenCalledOnce();
});

it("복구 대기 중 실패 정보를 표시하고 Escape로 알림을 먼저 닫은 뒤 취소를 확인한다", async () => {
  Object.assign(backend, createMockBackend());
  const start = vi.spyOn(backend, "startBatch").mockResolvedValue({ jobId: "job" });
  vi.spyOn(backend, "ackProgress").mockResolvedValue();
  await openWorkbench();
  fireEvent.click(await screen.findByRole("button", { name: "18장 일괄 변환" }));
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
  const id = screen.getByRole("row", { selected: true }).id.replace("queue-row-", "");
  const frame: Frame = { v: 1, seq: 1, jobId: "job", state: "blocked", reason: "recoveryRequired", needsRefresh: false,
    summary: { total: 18, written: 0, skipped: 1, keptOriginal: 0, failed: 0, canceled: 0, inputBytesWithOutput: 0, outputBytes: 0, itemsPerSecond: 0, elapsedMs: 1 },
    rows: [{ id, outcome: "skipped", reason: "targetUnmet", minTriedBytes: 601000, inputBytes: 900000,
      outputBytes: null, outputId: null, outputName: null, outputPath: null, width: null, height: null }] };
  await act(async () => start.mock.calls[0][1](frame));
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "재개" }).disabled).toBe(true);
  // The label may be its own element (e.g. <strong>); match the smallest element holding the whole sentence.
  const failureText = "실패 사유 · " + describeReason("targetUnmet");
  expect(screen.getByText((_, el) => !!el && el.textContent === failureText &&
    ![...el.children].some(child => child.textContent === failureText))).toBeTruthy();
  expect(screen.getByText("최저 시도 601 KB", { exact: true })).toBeTruthy();
  expect(screen.getByRole("alert")).toBeTruthy();
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.keyDown(document.body, { key: "Escape" });
  const dialog = screen.getByRole("dialog", { name: "변환을 취소할까요?" });
  // Destructive confirmation: the cancel button keeps the work going, the confirm button stops it.
  expect(within(dialog).getByRole("button", { name: "계속 변환" })).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "변환 중지" })).toBeTruthy();
});

it("실패만 재시도는 출력 경로·파일명 패턴·변환 규칙이 모두 유효할 때만 실행한다", async () => {
  const { result } = renderHook(useWorkspaceController);
  await act(async () => {});
  const retry = vi.fn();
  const wb = { ...result.current, outputPath: "output", retry,
    summary: { total: 1, written: 0, skipped: 0, keptOriginal: 0, failed: 1, canceled: 0,
      inputBytesWithOutput: 0, outputBytes: 0, itemsPerSecond: 0, elapsedMs: 1 } };
  const tree = (state: typeof wb) => <WorkbenchContext.Provider value={state}><Inspector /></WorkbenchContext.Provider>;
  const { rerender } = render(tree(wb));
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "실패만 재시도" });
  for (const change of [
    { outputPath: "" },
    { destination: { ...wb.destination, pattern: "{bad}" } },
    { rules: { ...wb.rules, resize: { kind: "width" as const, pixels: 0 } } },
  ]) {
    rerender(tree({ ...wb, ...change }));
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(retry).not.toHaveBeenCalled();
  }
  rerender(tree(wb));
  fireEvent.click(button);
  expect(retry).toHaveBeenCalledOnce();
});

it("계획을 기다리는 동안 큐 편집을 잠그고 전체 비우기로 체크 해제한 항목까지 지운다", async () => {
  Object.assign(backend, createMockBackend());
  let rejectPlan!: (reason: Error) => void;
  vi.spyOn(backend, "planBatch").mockImplementation(() => new Promise((_, reject) => { rejectPlan = reject; }));
  await openWorkbench();
  const clear = await screen.findByRole<HTMLButtonElement>("button", { name: "전체 비우기" });
  fireEvent.click(screen.getByRole("button", { name: "18장 일괄 변환" }));
  for (const button of [clear, screen.getByTitle(/Ctrl\+O/i), screen.getByTitle(/Ctrl\+Shift\+O/i), screen.getByTitle("체크한 이미지 제거")]) {
    expect(button.matches(":disabled")).toBe(true);
  }
  const grid = screen.getByRole("grid");
  for (const box of within(grid).getAllByRole<HTMLInputElement>("checkbox")) {
    expect(box.disabled).toBe(true);
  }
  fireEvent.keyDown(grid, { key: " " });
  expect(screen.getByRole("button", { name: "18장 일괄 변환" })).toBeTruthy();
  await act(async () => rejectPlan(new Error("중단")));
  fireEvent.keyDown(screen.getByRole("grid"), { key: " " });
  expect(screen.getByRole("button", { name: "17장 일괄 변환" })).toBeTruthy();
  fireEvent.click(clear);
  await waitFor(() => expect(screen.queryByRole("grid")).toBeNull());
});

it("shows two inspector tabs and offers comparison only when a photo is selected", async () => {
  await openWorkbench();
  expect(screen.getAllByRole("tab").map(tab => tab.textContent)).toEqual(["변환 설정", "출력 규칙"]);
  expect(screen.queryByRole("slider", {name:"전·후 분할 위치"})).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>("button", {name:"크게 비교"}).disabled).toBe(true);
  fireEvent.keyDown(screen.getByRole("tab", {name:"변환 설정"}), {key:"End"});
  expect(document.activeElement).toBe(screen.getByRole("tab", {name:"출력 규칙"}));
});

it("debounces 1536px previews while the comparison is open and only estimates rows during ordinary browsing", async () => {
  vi.useFakeTimers();
  try {
    Object.assign(backend, createMockBackend());
    const request = vi.spyOn(backend, "getPreview").mockRejectedValue(new Error("미리보기 실패"));
    const estimates = vi.spyOn(backend, "estimateItems");
    const individual = vi.spyOn(backend, "estimateItem");
    const {result, unmount} = renderHook(useWorkspaceController);
    await act(async () => {});
    const second = result.current.items[1].id;
    act(() => result.current.select(second));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(estimates).toHaveBeenCalled();
    expect(result.current.estimates[second]).toBeTruthy();
    expect(request).not.toHaveBeenCalled();
    act(() => {
      result.current.toggle(result.current.items[0].id);
      result.current.toggle(second);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    const batchRequests = estimates.mock.calls.length;
    act(() => result.current.select(result.current.items[0].id));
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(result.current.estimates[result.current.items[0].id]).toBeTruthy();
    expect(individual).not.toHaveBeenCalled();
    expect(estimates).toHaveBeenCalledTimes(batchRequests);
    expect(request).not.toHaveBeenCalled();
    act(() => result.current.setRules({ ...result.current.rules, guardGrowth: false }));
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(individual).toHaveBeenLastCalledWith(result.current.queueId, result.current.items[0].id, result.current.rules, expect.any(Number));

    act(() => result.current.openCompare(second));
    await act(async () => { await vi.advanceTimersByTimeAsync(249); });
    expect(request).not.toHaveBeenCalled();
    act(() => result.current.setRules({...result.current.rules, format:"jpeg"}));
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(result.current.queueId, second, result.current.rules, expect.any(Number), 1536);
    expect(result.current.previewError).toBe("미리보기 실패");
    act(() => result.current.select(result.current.items[0].id));
    act(() => result.current.closeCompare());
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(request).toHaveBeenCalledTimes(1);
    unmount();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

it("keeps the selected appearance while deleting and restoring a built-in preset", { timeout: 30_000 }, async () => {
  await openWorkbench();
  const restore = screen.getByText<HTMLButtonElement>("기본 복원");
  expect(restore.disabled).toBe(true);
  for (const [label, key] of [
    ["테라코타 웜 스튜디오","terracotta"], ["에메랄드 세이지","emerald"], ["아이리스 바이올렛","violet"],
    ["옵시디언 골드","obsidian"], ["코발트 슬레이트","cobalt"],
  ]) {
    fireEvent.click(screen.getByLabelText(label));
    await waitFor(() => expect(document.documentElement.dataset.palette).toBe(key));
  }
  fireEvent.click(within(screen.getByRole("group", {name:"테마"})).getByRole("button", {name:"다크"}));
  await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));
  fireEvent.click(screen.getByLabelText("웹·블로그 최적화 편집"));
  const editor = await screen.findByRole("dialog",{name:"프리셋 편집"});
  fireEvent.click(within(editor).getByRole("button",{name:"삭제"}));
  const confirmation = await screen.findByRole("dialog",{name:"프리셋 삭제"});
  expect(document.getElementById(confirmation.getAttribute("aria-describedby")!)?.textContent).toContain("다시 추가");
  fireEvent.click(within(confirmation).getByRole("button",{name:"삭제"}));
  await waitFor(() => expect(screen.queryByLabelText("웹·블로그 최적화 편집")).toBeNull());
  await waitFor(() => expect(document.activeElement?.getAttribute("data-preset-id")).toBe("P2"), { timeout: 5000 });
  expect(restore.disabled).toBe(false);
  const afterDelete = await backend.listPresets();
  fireEvent.click(restore);
  const cancelPrompt = await screen.findByRole("dialog",{name:"내장 프리셋 기본 복원"});
  expect(document.getElementById(cancelPrompt.getAttribute("aria-describedby")!)?.textContent).toContain("수정한 내장");
  fireEvent.click(within(cancelPrompt).getByRole("button",{name:"취소"}));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(await backend.listPresets()).toEqual(afterDelete);
  fireEvent.click(restore);
  const restorePrompt = await screen.findByRole("dialog",{name:"내장 프리셋 기본 복원"});
  fireEvent.click(within(restorePrompt).getByRole("button",{name:"복원"}));
  expect(await screen.findByLabelText("웹·블로그 최적화 편집")).toBeTruthy();
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(restore.disabled).toBe(true);
});

it("enables restore for an edited built-in, even when no item was deleted", { timeout: 30_000 }, async () => {
  const list = await backend.listPresets();
  const original = list.items[1];
  await backend.updatePreset(original.id, { ...original, description: "편집한 내장 규칙" }, list.revision);
  await openWorkbench();
  const restore = screen.getByText<HTMLButtonElement>("기본 복원");
  expect(restore.disabled).toBe(false);
  fireEvent.click(restore);
  fireEvent.click(within(await screen.findByRole("dialog",{name:"내장 프리셋 기본 복원"})).getByRole("button",{name:"복원"}));
  await waitFor(() => expect(restore.disabled).toBe(true));
  expect((await backend.listPresets()).items[1].description).toBe(original.description);
});

it("keeps manual rules and focuses the new-preset button when the last preset is deleted from its menu", { timeout: 30_000 }, async () => {
  let list = await backend.listPresets();
  for (const preset of list.items.slice(1)) list = await backend.deletePreset(preset.id, list.revision);
  await openWorkbench();
  const menu = screen.getByLabelText("웹·블로그 최적화 메뉴");
  fireEvent.click(menu);
  fireEvent.click(within(screen.getByRole("group", {name:"웹·블로그 최적화 작업"})).getByRole("button",{name:"삭제"}));
  const confirmation = await screen.findByRole("dialog",{name:"프리셋 삭제"});
  fireEvent.click(within(confirmation).getByRole("button",{name:"삭제"}));
  const quick = screen.getByRole<HTMLButtonElement>("combobox", {name:"프리셋 빠른 선택"});
  await waitFor(() => expect(quick.textContent).toBe("직접 설정"));
  expect(quick.disabled).toBe(false);
  await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toBe("새 프리셋"), { timeout: 5000 });
});

it("uses the appearance cache before initialization and persists confirmed settings after a write conflict", async () => {
  localStorage.setItem("imagefit.appearance", JSON.stringify({colorPalette:"violet", themeMode:"dark"}));
  const report = vi.fn();
  const {result} = renderHook(() => useAppearance(report));
  expect(result.current.settings.colorPalette).toBe("violet");
  expect(document.documentElement.dataset.theme).toBe("dark");
  const stored = await backend.loadSettings();
  act(() => result.current.initialize(stored));
  expect(readInitialAppearance().colorPalette).toBe(stored.colorPalette);
  await backend.saveSettings({ ...stored, colorPalette: "emerald" }, stored.revision);
  act(() => result.current.setAppearance({colorPalette:"obsidian"}));
  await waitFor(() => expect(report).toHaveBeenCalledOnce());
  expect(readInitialAppearance().colorPalette).toBe("emerald");
  act(() => result.current.setAppearance({themeMode:"dark"}));
  await waitFor(() => expect(readInitialAppearance()).toEqual({colorPalette:"emerald",themeMode:"dark"}));
});

it("shows a persistent read-only notice and guards preset and appearance writes", { timeout: 30_000 }, async () => {
  Object.assign(backend, createMockBackend({ empty: true, readOnly: true }));
  const save = vi.spyOn(backend, "saveSettings");
  await openWorkbench();
  const notice = (await screen.findByText(readOnlyMessage)).closest("[role=status]");
  expect(notice).toBeTruthy();
  expect(screen.getByLabelText<HTMLButtonElement>("새 프리셋").disabled).toBe(true);
  expect(screen.getByText<HTMLButtonElement>("기본 복원").disabled).toBe(true);
  expect(screen.getByLabelText<HTMLButtonElement>("웹·블로그 최적화 편집").disabled).toBe(true);
  expect(screen.getByLabelText<HTMLButtonElement>("웹·블로그 최적화 메뉴").disabled).toBe(true);
  fireEvent.click(screen.getByLabelText("에메랄드 세이지"));
  await waitFor(() => expect(document.documentElement.dataset.palette).toBe("emerald"));
  fireEvent.click(within(screen.getByRole("group", {name:"테마"})).getByRole("button", {name:"다크"}));
  await waitFor(() => expect(document.documentElement.dataset.theme).toBe("dark"));
  expect(save).not.toHaveBeenCalled();
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(screen.getByText(readOnlyMessage)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "읽기 전용 안내 닫기" }));
  expect(screen.queryByText(readOnlyMessage)).toBeNull();
});

it("turns a readOnlyStorage save failure into the single read-only notice", { timeout: 30_000 }, async () => {
  const save = vi.spyOn(backend, "saveSettings").mockRejectedValue(readOnlyError());
  await openWorkbench();
  expect(screen.queryByText(readOnlyMessage)).toBeNull();
  fireEvent.click(screen.getByLabelText("에메랄드 세이지"));
  expect(await screen.findByText(readOnlyMessage)).toBeTruthy();
  expect(document.documentElement.dataset.palette).toBe("emerald");
  fireEvent.click(screen.getByLabelText("아이리스 바이올렛"));
  await waitFor(() => expect(document.documentElement.dataset.palette).toBe("violet"));
  expect(save).toHaveBeenCalledOnce();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getAllByText(readOnlyMessage)).toHaveLength(1);
  expect(screen.getByLabelText<HTMLButtonElement>("새 프리셋").disabled).toBe(true);
});

it("has a compact title bar without a menu bar or native select", async () => {
  await openWorkbench();
  const bar = document.querySelector<HTMLElement>(".wb-title")!;
  expect(within(bar).queryByRole("button", { name: /^(파일|보기)$/ })).toBeNull();
  expect(document.querySelector("select")).toBeNull();
  expect(bar.querySelectorAll("[data-palette-option]")).toHaveLength(5);
  const theme = within(bar).getByRole("group", { name: "테마" });
  const [system, light, dark] = within(theme).getAllByRole("button");
  expect(system.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(light);
  await waitFor(() => expect(document.documentElement.dataset.theme).toBe("light"));
  expect(light.getAttribute("aria-pressed")).toBe("true");
  expect(dark.getAttribute("aria-pressed")).toBe("false");
});

it("네이티브 창이 최대화되거나 복원되면 버튼 이름과 아이콘을 갱신하고 리스너를 해제한다", async () => {
  let maximized = true;
  const unlisten = vi.fn();
  const onResized = vi.fn((_callback: () => Promise<void>) => Promise.resolve(unlisten));
  const toggleMaximize = vi.fn();
  const handle = { isMaximized: async () => maximized, onResized, toggleMaximize };
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  try {
    vi.mocked(getCurrentWindow).mockReturnValue(handle as unknown as ReturnType<typeof getCurrentWindow>);
    const { unmount } = render(<App />);
    const restore = await screen.findByRole<HTMLButtonElement>("button", { name: "이전 크기로 복원" });
    const restoreIcon = restore.querySelector("path")?.getAttribute("d");
    fireEvent.click(restore);
    expect(toggleMaximize).toHaveBeenCalledOnce();
    maximized = false;
    await act(onResized.mock.calls[0][0]);
    expect(restore.getAttribute("aria-label")).toBe(restore.title);
    expect(restore.title).toBe(koT("title.maximize"));
    expect(restore.querySelector("path")?.getAttribute("d")).not.toBe(restoreIcon);
    unmount();
    await act(async () => {});
    expect(unlisten).toHaveBeenCalledOnce();
  } finally { vi.mocked(getCurrentWindow).mockReset(); vi.unstubAllGlobals(); }
});

/** Page text minus file paths (sample folder names stay as the user named them). */
function visibleTextWithoutPaths() {
  const copy = document.body.cloneNode(true) as HTMLElement;
  copy.querySelectorAll(".wb-save-path").forEach(node => node.remove());
  return copy.textContent ?? "";
}

it("switches every label to the chosen language and saves the choice", { timeout: 30_000 }, async () => {
  const save = vi.spyOn(backend, "saveSettings");
  await openWorkbench();
  expect(document.documentElement.lang).toBe("ko");
  expect(document.title).toBe("딱맞춤 · KiloFit");
  const trigger = screen.getByRole("button", { name: "언어 KO" });
  fireEvent.click(trigger);
  const menu = screen.getByRole("menu");
  expect(within(menu).getAllByRole("menuitemradio").map(item => item.getAttribute("aria-checked"))).toEqual(["true", "false", "false", "false"]);
  fireEvent.keyDown(menu, { key: "Escape" });
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(trigger);

  fireEvent.click(trigger);
  fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitemradio", { name: /English/ }));
  await waitFor(() => expect(document.documentElement.lang).toBe("en"));
  expect(document.title).toBe("KiloFit");
  expect(screen.getByRole("button", { name: "Language EN" }).textContent).toContain("EN");
  expect(screen.getByRole("tab", { name: "Conversion" })).toBeTruthy();
  expect(screen.getByLabelText("Emerald Sage")).toBeTruthy();
  expect(screen.getAllByText("Web & Blog").length).toBeGreaterThan(0);
  expect(visibleTextWithoutPaths().match(/.{0,40}[가-힣]+.{0,40}/)?.[0]).toBeUndefined();
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ locale: "en" }), expect.any(Number)));

  fireEvent.click(screen.getByRole("button", { name: "Language EN" }));
  fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitemradio", { name: /简体中文/ }));
  await waitFor(() => expect(document.documentElement.lang).toBe("zh-CN"));
  expect(screen.getByRole("tab", { name: "转换设置" })).toBeTruthy();
  expect(visibleTextWithoutPaths().match(/.{0,40}[가-힣]+.{0,40}/)?.[0]).toBeUndefined();
});

it("rejects an unsupported language in stored settings like the native backend", async () => {
  const api = createMockBackend({ empty: true });
  const settings = await api.loadSettings();
  await expect(api.saveSettings({ ...settings, locale: "fr" as never }, settings.revision)).rejects.toMatchObject({ code: "validation" });
  await expect(api.saveSettings({ ...settings, locale: "ja" }, settings.revision)).resolves.toBeTruthy();
});
