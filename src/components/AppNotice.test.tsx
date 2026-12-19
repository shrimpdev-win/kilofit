import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { backend } from "../lib/backend";
import { koT } from "../lib/i18n";
import { createMockBackend } from "../lib/mockBackend";
import type { ScanResult } from "../lib/types";
import App from "../App";

vi.mock("../lib/backend", async () => {
  const { createMockBackend } = await import("../lib/mockBackend");
  return { backend: createMockBackend({ empty: true }), isNative: false, importBrowserFiles: vi.fn() };
});

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(backend, createMockBackend({ empty: true }));
  localStorage.clear();
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

const issue = (displayName: string) => ({ displayName, code: "unsupportedFormat" });
const result = (added: number, duplicates: number, unsupported: string[] = []): ScanResult =>
  ({ scanId: "scan", added, report: { duplicates, denied: [], unsupported: unsupported.map(issue) } });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const toast = () => screen.queryByRole("alert");
const ghost = () => document.querySelector(".app-notice.is-leaving");

async function open() {
  render(<App />);
  await pass(100);
  const pick = vi.spyOn(backend, "pickInputs");
  const add = async () => { fireEvent.click(screen.getByTitle(/Ctrl\+O/i)); await pass(0); };
  return {
    scan: (value: ScanResult) => { pick.mockResolvedValueOnce(value); return add(); },
    fail: () => { pick.mockRejectedValueOnce(new Error("입력 알림")); return add(); },
  };
}

it.each([["info", result(1, 1)], ["warn", result(5, 0, ["a.txt", "b.txt"])]])("closes a %s toast after 3 seconds and fades out only its picture", async (tone, value) => {
  const { scan } = await open();
  await scan(value);
  expect(toast()?.classList.contains(`is-${tone}`)).toBe(true);
  await pass(2999);
  expect(toast()).toBeTruthy();
  await pass(1);
  expect(toast()).toBeNull();
  expect(ghost()?.getAttribute("aria-hidden")).toBe("true");
  expect(ghost()?.querySelector("button")).toBeNull();
  await pass(180);
  expect(document.querySelector(".app-notice")).toBeNull();
});

it("closes an error toast after 4.5 seconds", async () => {
  const { fail } = await open();
  await fail();
  expect(toast()?.textContent).toContain("입력 알림");
  await pass(4499);
  expect(toast()).toBeTruthy();
  await pass(1);
  expect(toast()).toBeNull();
});

it("holds the countdown under the pointer or the focus and then continues it", async () => {
  const { scan } = await open();
  await scan(result(1, 1));
  await pass(1000);
  fireEvent.mouseEnter(toast()!);
  await pass(10_000);
  const button = screen.getByRole("button", { name: "알림 닫기" });
  act(() => button.focus());
  fireEvent.mouseLeave(toast()!);
  await pass(10_000);
  expect(toast()).toBeTruthy();
  act(() => button.blur());
  await pass(1999);
  expect(toast()).toBeTruthy();
  await pass(1);
  expect(toast()).toBeNull();
});

it("gives a repeated text its full time again", async () => {
  const { scan } = await open();
  await scan(result(1, 1));
  await pass(2500);
  await scan(result(1, 1));
  await pass(2999);
  expect(toast()).toBeTruthy();
  await pass(1);
  expect(toast()).toBeNull();
});

it("closes at once with Escape or its button, and a closed toast does not hold the next one", async () => {
  const { scan } = await open();
  await scan(result(1, 1));
  fireEvent.mouseEnter(toast()!);
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(toast()).toBeNull();
  await scan(result(1, 1));
  expect(ghost()).toBeNull();
  await pass(3000);
  expect(toast()).toBeNull();
  await scan(result(1, 1));
  fireEvent.click(screen.getByRole("button", { name: "알림 닫기" }));
  expect(toast()).toBeNull();
});

it("summarizes a scan with counts and names a file only when it is the only one skipped", async () => {
  const { scan } = await open();
  await scan(result(2023, 0, Array.from({ length: 19 }, (_, i) => `desktop-${i}.ini`)));
  expect(toast()?.textContent).toBe("2023장 추가 · 미지원 19장");
  await scan(result(3, 2, ["desktop.ini"]));
  expect(toast()?.textContent).toBe("3장 추가 · 중복 2장 제외 · 미지원 1장 · desktop.ini");
  await scan(result(0, 0, ["아주 긴 이름의 ".repeat(8) + "설계 원본.psd"]));
  const name = toast()!.textContent!.split(" · ")[2];
  expect(name.length).toBeLessThanOrEqual(32);
  expect(name.endsWith("설계 원본.psd")).toBe(true);
});

it("does not fall back to the loading message when the toast about an unreadable list closes", async () => {
  vi.spyOn(backend, "listInputs").mockRejectedValue(new Error("목록 실패"));
  render(<App />);
  await pass(100);
  expect(toast()?.textContent).toContain("목록 실패");
  await pass(4500);
  expect(toast()).toBeNull();
  expect(screen.queryByText(koT("app.loading"))).toBeNull();
  expect(document.querySelector(".workspace-message")).toBeNull();
});
