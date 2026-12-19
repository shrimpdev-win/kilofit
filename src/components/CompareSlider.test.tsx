import type { ComponentProps } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Estimate, QueueItem } from "../lib/types";
import { CompareSlider } from "./CompareSlider";

const original = { url: "before.png", rev: 1, width: 900, height: 600 };
const result = { url: "after.png", rev: 1, width: 600, height: 400 };
const estimate: Estimate = {
  id: "photo", width: 600, height: 400, outputFormat: "jpeg", estimatedBytes: 3000,
  predicted: "write", qualityUsed: 80, note: null,
};
const selected = { id: "photo", width: 900, height: 600, thumb: original } as QueueItem;
const props: ComponentProps<typeof CompareSlider> = {
  selected, preview: { rev: 1, before: original, after: result, estimate, isFinal: false },
  loading: false, final: false, error: null, zoom: "fit", onZoomChange: () => {},
};

afterEach(() => vi.restoreAllMocks());

describe("큰 비교 이미지", () => {
  it("새 규칙을 계산하는 동안 같은 사진의 고해상도 레이어만 유지한다", () => {
    const item = { ...selected, thumb: { ...original, url: "thumb.png", width: 160 } };
    const { container, rerender } = render(<CompareSlider {...props} selected={item} />);
    const sources = () => Array.from(container.querySelectorAll("img"), img => img.getAttribute("src"));
    rerender(<CompareSlider {...props} selected={item} preview={null} loading />);
    expect(sources()).toEqual(["before.png", "after.png"]);
    expect(screen.getByRole("status").textContent).toContain("생성 중");
    rerender(<CompareSlider {...props} selected={{ ...item, id: "next" }} preview={null} loading />);
    expect(sources()).toEqual(["thumb.png"]);
  });
  it("미리보기를 기다리는 동안 작은 썸네일을 실제 크기가 아니라 예상 출력 상자에 맞춰 흐리게 늘린다", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 600));
    const item = { ...selected, width: 4000, height: 3000, thumb: { url: "thumb.png", rev: 1, width: 100, height: 75 } };
    const { container, rerender } = render(<CompareSlider {...props} selected={item} preview={null} loading />);
    const image = () => container.querySelector<HTMLImageElement>('img[data-side="before"]')!;
    // 예상 출력이 없으면 원본 비율·크기로 상자를 잡는다: 4000×3000 → 800×600에 맞춤.
    expect([image().style.width, image().style.height]).toEqual(["800px", "600px"]);
    expect(image().classList.contains("is-placeholder")).toBe(true);
    // 예상 출력(400×300)이 있으면 그 크기를 기준으로 잡는다. 맞춤은 확대하지 않으므로 400×300 그대로다.
    rerender(<CompareSlider {...props} selected={item} preview={null} loading expectedSize={{ width: 400, height: 300 }} />);
    expect([image().style.width, image().style.height]).toEqual(["400px", "300px"]);
    // 미리보기가 오면 결과(600×400) 크기로 바뀌고 흐림이 사라진다.
    rerender(<CompareSlider {...props} selected={item} expectedSize={{ width: 400, height: 300 }} />);
    expect(image().style.width).toBe("600px");
    expect(image().classList.contains("is-placeholder")).toBe(false);
  });

  it("결과의 픽셀 크기로 두 레이어를 함께 확대하고 이동하며 맞춤에서 중심을 복원한다", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 300, 200));
    const { container, rerender } = render(<CompareSlider {...props} />);
    const stage = screen.getByRole("group", { name: "이미지 비교 영역" });
    const images = Array.from(container.querySelectorAll("img"));
    expect(images.map(image => image.style.width)).toEqual(["300px", "300px"]);
    rerender(<CompareSlider {...props} zoom={2} />);
    expect(images.map(image => image.style.width)).toEqual(["1200px", "1200px"]);
    Object.assign(stage, { setPointerCapture: vi.fn() });
    fireEvent.pointerDown(stage, { pointerId: 7, button: 0, isPrimary: true, clientX: 40, clientY: 40 });
    fireEvent.pointerMove(stage, { pointerId: 7, clientX: 130, clientY: 80 });
    expect(images[0].style.transform).toContain("translate(90px, 40px)");
    expect(images[1].style.transform).toBe(images[0].style.transform);
    fireEvent.keyDown(stage, { key: "ArrowDown" });
    expect(images[0].style.transform).toContain("translate(90px, 8px)");
    rerender(<CompareSlider {...props} zoom="fit" />);
    expect(stage.tabIndex).toBe(0);
    rerender(<CompareSlider {...props} zoom={1} />);
    expect(images[0].style.transform).toContain("translate(0px, 0px)");
    expect(images[1].style.transform).toBe(images[0].style.transform);
  });

  it("휠로 배율 단계를 선택하고 분할선은 이미지 좌표와 독립적으로 드래그한다", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 0, 400, 200));
    const onZoomChange = vi.fn();
    const { container } = render(<CompareSlider {...props} zoom={1} onZoomChange={onZoomChange} />);
    const stage = screen.getByRole("group", { name: "이미지 비교 영역" });
    fireEvent.wheel(stage, { deltaY: -100 });
    fireEvent.wheel(stage, { deltaY: 100 });
    expect(onZoomChange.mock.calls).toEqual([[2], ["fit"]]);
    const divider = screen.getByRole("slider", { name: "전·후 분할 위치" });
    Object.assign(divider, { setPointerCapture: vi.fn(), hasPointerCapture: () => true });
    fireEvent.pointerDown(divider, { pointerId: 8, button: 0, isPrimary: true, clientX: 240 });
    const layout = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
    const measured = layout.mock.calls.length;
    for (const clientX of [260, 300, 340]) fireEvent.pointerMove(divider, { pointerId: 8, clientX });
    expect(layout.mock.calls.length).toBe(measured);
    expect(divider.getAttribute("aria-valuenow")).toBe("75");
    expect(container.querySelector("img")?.style.transform).toContain("translate(0px, 0px)");
    fireEvent.keyDown(divider, { key: "ArrowLeft", shiftKey: true });
    expect(divider.getAttribute("aria-valuenow")).toBe("65");
  });

  it("저장할 결과가 없거나 이미지 로딩이 실패하면 그 이유를 알린다", () => {
    const badEstimate: Estimate = { ...estimate, predicted: "targetUnmet", note: null };
    const { container, rerender } = render(<CompareSlider {...props} preview={{ ...props.preview!, estimate: badEstimate }} />);
    expect(screen.getByRole("status").textContent).toContain("목표 용량");
    expect(screen.queryByRole("slider")).toBeNull();
    rerender(<CompareSlider {...props} />);
    fireEvent.error(container.querySelector("img[data-side='after']")!);
    expect(screen.getByRole("status").textContent).toContain("이미지 파일을 불러올 수 없습니다");
    expect(screen.queryByRole("slider")).toBeNull();
    rerender(<CompareSlider {...props} preview={null} error="원본 파일을 찾을 수 없습니다." />);
    expect(screen.getByRole("status").textContent).toBe("원본 파일을 찾을 수 없습니다.");
  });

  it("중앙 크롭과 확대 방지 패딩에서 원본의 피사체를 결과 좌표에 맞춘다", () => {
    const item = { ...selected, width: 200, height: 100 };
    const crop = { resize: { kind: "crop" as const, width: 600, height: 400 }, preventUpscale: false };
    const { container, rerender } = render(<CompareSlider {...props} selected={item} geometry={crop} zoom={1} />);
    const before = container.querySelector<HTMLImageElement>("img[data-side='before']")!;
    expect(before.style.objectFit).toBe("cover");
    const pad = { resize: { ...crop.resize, kind: "pad" as const }, preventUpscale: true };
    rerender(<CompareSlider {...props} selected={item} geometry={pad} zoom={1} />);
    expect(before.style.objectFit).toBe("contain");
    expect(parseFloat(before.style.paddingInline)).toBeCloseTo(200);
    expect(parseFloat(before.style.paddingBlock)).toBeCloseTo(150);
  });
});
