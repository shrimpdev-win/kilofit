import { afterEach, describe, expect, it, vi } from "vitest";
import { StrictMode, type ComponentProps } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { builtinPresets } from "../lib/presets";
import { I18nProvider } from "../lib/i18n";
import type { PreviewResult, QueueItem, Summary } from "../lib/types";
import { BatchAnnouncement } from "./Inspector";
import { CompareSlider } from "./CompareSlider";
import { PresetEditorDialog } from "./PresetEditorDialog";
import { RuleFields } from "./RuleFields";
import { ConfirmDialog } from "./ConfirmDialog";

afterEach(cleanup);

describe("인스펙터", () => {
  it("StrictMode에서 각 완료·취소 결과를 기존 라이브 영역에 한 번만 게시한다", () => {
    const summary: Summary = { total: 3, written: 1, keptOriginal: 1, failed: 1, skipped: 0,
      canceled: 0, inputBytesWithOutput: 15000, outputBytes: 5000, itemsPerSecond: 2, elapsedMs: 1500 };
    const tree = (notice: ComponentProps<typeof BatchAnnouncement>["notice"]) =>
      <StrictMode><BatchAnnouncement notice={notice} /></StrictMode>;
    const { rerender } = render(tree(null));
    const region = screen.getByRole("status", { name: "일괄 변환 알림" });
    expect(region.textContent).toBe("");
    expect(region.getAttribute("aria-live")).toBe("polite");
    const mutations = new MutationObserver(() => {});
    mutations.observe(region, { childList: true, characterData: true, subtree: true });
    const insertions = () => mutations.takeRecords().flatMap(record => Array.from(record.addedNodes));
    rerender(tree({ id: 1, state: "completed", summary }));
    expect(insertions()).toHaveLength(1);
    expect(region.textContent).toContain("3장 중 2장 저장");
    rerender(tree({ id: 1, state: "completed", summary: { ...summary } }));
    expect(mutations.takeRecords()).toHaveLength(0);
    rerender(tree(null));
    expect(region.textContent).toBe("");
    insertions();
    rerender(tree({ id: 2, state: "completed", summary }));
    expect(insertions()).toHaveLength(1);
    rerender(tree({ id: 3, state: "canceled", summary: { ...summary, failed: 0, canceled: 1 } }));
    expect(insertions()).toHaveLength(1);
    expect(region.textContent).toContain("일괄 변환 취소.");
    expect(region.textContent).toContain("1장 취소");
    expect(screen.getByRole("status", { name: "일괄 변환 알림" })).toBe(region);
    mutations.disconnect();
  });

  it("예상과 실제 결과를 표시하고 키보드로 분할 위치를 조정한다", () => {
    const ref = { url: "sample.png", width: 100, height: 80, rev: 1 };
    const selected = { id: "sample", thumb: ref } as QueueItem;
    const preview = { before: ref, after: ref } as PreviewResult;
    const zoomProps = { zoom: "fit" as const, onZoomChange: vi.fn() };
    const { rerender } = render(<CompareSlider {...zoomProps} selected={selected} preview={null} loading final={false} error={null} />);
    expect(screen.getByText("결과 (예상)")).toBeTruthy();
    expect(screen.getByText("고해상도 미리보기 생성 중…")).toBeTruthy();
    rerender(<CompareSlider {...zoomProps} selected={selected} preview={preview} loading={false} final error={null} />);
    expect(screen.getByText("결과")).toBeTruthy();
    const control = screen.getByRole("slider", { name: "전·후 분할 위치" });
    fireEvent.keyDown(control, { key: "ArrowLeft" });
    expect(control.getAttribute("aria-valuenow")).toBe("49");
    fireEvent.keyDown(control, { key: "End" });
    expect(control.getAttribute("aria-valuenow")).toBe("100");
  });

  it("내장 프리셋의 삭제를 허용하고 중복 이름을 거부한다", () => {
    const remove = vi.fn();
    const duplicate = vi.fn();
    const p = builtinPresets[0];
    render(<PresetEditorDialog preset={p} initial={p} presets={builtinPresets} capabilities={null}
      onSave={vi.fn()} onClose={vi.fn()} onDelete={remove} onDuplicate={duplicate} onReset={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "삭제" }));
    expect(remove).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByRole("textbox", { name: "설명" }), { target: { value: "상품 상세 이미지" } });
    fireEvent.click(screen.getByRole("button", { name: "복제" }));
    expect(duplicate).toHaveBeenCalledWith(expect.objectContaining({ description: "상품 상세 이미지" }));
    fireEvent.change(screen.getByRole("textbox", { name: "이름" }), { target: { value: builtinPresets[1].name } });
    expect((screen.getByRole("button", { name: "저장" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "복제" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("PNG를 선택하면 무손실 인코딩을 적용한다", () => {
    const onChange = vi.fn();
    render(<RuleFields rules={builtinPresets[0].rules} capabilities={null} onChange={onChange} />);
    fireEvent.click(screen.getByRole("combobox", { name: "출력 포맷" }));
    fireEvent.click(screen.getByRole("option", { name: "PNG" }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      format: "png", compression: { kind: "lossless" },
    }));
  });

  it("숫자를 지우는 동안 상위 규칙을 보존하고 포커스를 잃으면 유효값을 복원한다", () => {
    const rules = builtinPresets[2].rules;
    const onChange = vi.fn();
    render(<RuleFields rules={rules} capabilities={null} onChange={onChange} />);
    for (const label of ["길이", "목표 용량 KB"]) {
      const input = screen.getByRole<HTMLInputElement>("spinbutton", { name: label });
      const valid = input.value;
      fireEvent.change(input, { target: { value: "" } });
      expect(input.value).toBe("");
      expect(onChange).not.toHaveBeenCalled();
      fireEvent.blur(input);
      expect(input.value).toBe(valid);
    }
    fireEvent.change(screen.getByLabelText("목표 용량 KB"), { target: { value: "0.125" } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ compression: { kind: "target", maxBytes: 125, allowShrink: false } }));
  });

  it("WebP의 세 모드와 포맷별 품질을 보존하고 PNG 목표 모드의 추가 축소를 숨긴다", () => {
    const onChange = vi.fn();
    const rules = { ...builtinPresets[0].rules, compression: { kind: "quality" as const, quality: 82, qualityByFormat: { jpeg: 75, webp: 66 } } };
    const { rerender } = render(<RuleFields rules={rules} capabilities={null} onChange={onChange} />);
    expect(screen.getByRole("group", { name: "용량 제어" }).querySelectorAll("button")).toHaveLength(3);
    const slider = screen.getByRole<HTMLInputElement>("slider", { name: "품질" });
    expect(slider.value).toBe("66");
    fireEvent.change(slider, { target: { value: "88" } });
    expect(onChange).toHaveBeenCalledWith({ ...rules, compression: { ...rules.compression, quality: 88, qualityByFormat: { jpeg: 75, webp: 88 } } });
    rerender(<RuleFields rules={{ ...rules, format: "source" }} capabilities={null} onChange={onChange} />);
    expect(slider.value).toBe("82");
    fireEvent.change(slider, { target: { value: "90" } });
    expect(onChange).toHaveBeenLastCalledWith({ ...rules, format: "source", compression: { ...rules.compression, quality: 90 } });
    rerender(<RuleFields rules={{ ...builtinPresets[2].rules, format: "png" }} capabilities={null} onChange={onChange} />);
    expect(screen.queryByLabelText("목표 초과 시 추가 축소")).toBeNull();
  });

  it("영어 편집기에서도 다른 내장 프리셋의 한국어 원문 이름을 거부한다", () => {
    const p = builtinPresets[0];
    render(<I18nProvider locale="en"><PresetEditorDialog preset={p} initial={p} presets={builtinPresets} capabilities={null}
      onSave={vi.fn()} onClose={vi.fn()} onDelete={vi.fn()} onDuplicate={vi.fn()} onReset={vi.fn()} /></I18nProvider>);
    const name = screen.getByRole("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: builtinPresets[1].name } });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(true);
  });

  it("새 프리셋은 빨간 오류 없이 열리고, 이름 칸을 떠난 뒤에야 그 칸 바로 아래에 오류를 연결한다", () => {
    const p = builtinPresets[0];
    const draft = { name: "", shortcut: null, description: "", colorTag: p.colorTag, rules: p.rules, pattern: p.pattern };
    render(<PresetEditorDialog preset={null} initial={draft} presets={builtinPresets} capabilities={null}
      onSave={vi.fn()} onClose={vi.fn()} onDelete={vi.fn()} onDuplicate={vi.fn()} onReset={vi.fn()} />);
    const name = screen.getByRole("textbox", { name: "이름" });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(name.getAttribute("aria-invalid")).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "저장" }).disabled).toBe(true);
    fireEvent.blur(name);
    const error = screen.getByRole("alert");
    expect(error.textContent).toBe("이름을 입력하세요.");
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(name.getAttribute("aria-describedby")).toBe(error.id);
    // 오류는 이름 줄 바로 다음에 있다(대화상자 맨 아래가 아니다).
    expect(name.closest("label")?.nextElementSibling).toBe(error);
    fireEvent.change(name, { target: { value: "새 이름" } });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(name.getAttribute("aria-invalid")).toBeNull();
  });

  it("파괴적 확인은 위험 버튼과 바뀐 취소 문구를 쓰고, 일반 확인은 강조 버튼을 쓴다", () => {
    const { unmount } = render(<ConfirmDialog title="변환 취소" message="중지할까요?" confirmLabel="변환 중지" danger cancelLabel="계속 변환"
      onConfirm={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByRole("button", { name: "변환 중지" }).className).toContain("pb-btn--danger-solid");
    expect(screen.getByRole("button", { name: "계속 변환" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "닫기" }).querySelector("svg")).toBeTruthy();
    unmount();
    render(<ConfirmDialog title="확인" message="계속할까요?" onConfirm={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByRole("button", { name: "확인" }).className).toContain("pb-btn--accent");
    expect(screen.getByRole("button", { name: "취소" })).toBeTruthy();
  });
});
