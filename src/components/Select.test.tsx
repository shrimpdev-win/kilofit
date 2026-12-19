import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Select } from "./Select";

const options = [
  { value: "jpeg", label: "JPEG" }, { value: "png", label: "PNG" }, { value: "webp", label: "WebP" },
  { value: "keep", label: "원본 유지" }, { value: "pad", label: "Padding" },
];

function setup(props: { disabled?: boolean; locked?: boolean } = {}) {
  const onChange = vi.fn();
  const onOuterKey = vi.fn();
  function Harness({ disabled, locked }: { disabled?: boolean; locked?: boolean }) {
    const [value, setValue] = useState("png");
    return <div onKeyDown={onOuterKey}><fieldset disabled={locked}><label><span>포맷</span>
      <Select label="포맷" value={value} options={options} disabled={disabled} onChange={next => { onChange(next); setValue(next); }} />
    </label></fieldset><button type="button">밖</button></div>;
  }
  const view = render(<Harness {...props} />);
  const trigger = screen.getByRole<HTMLButtonElement>("combobox", { name: "포맷" });
  const press = (key: string, init = {}) => fireEvent.keyDown(trigger, { key, ...init });
  const active = () => document.getElementById(trigger.getAttribute("aria-activedescendant") ?? "")?.dataset.value;
  return { onChange, onOuterKey, trigger, press, active, relock: () => view.rerender(<Harness locked />) };
}
const isOpen = () => screen.queryByRole("listbox") !== null;

afterEach(() => vi.restoreAllMocks());

describe("Select", () => {
  it("connects the trigger to its list and marks the chosen option", () => {
    const { trigger } = setup();
    expect(trigger.textContent).toBe("PNG");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.hasAttribute("aria-controls")).toBe(false);
    fireEvent.click(trigger);
    const list = screen.getByRole("listbox", { name: "포맷" });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(trigger.getAttribute("aria-controls")).toBe(list.id);
    expect(list.parentElement).toBe(document.body);
    expect(screen.getAllByRole("option")).toHaveLength(5);
    expect(screen.getAllByRole("option", { selected: true }).map(node => node.dataset.value)).toEqual(["png"]);
    fireEvent.click(trigger);
    expect(isOpen()).toBe(false);
  });

  it.each(["Enter", " ", "ArrowDown", "ArrowUp"])("opens with %j on the chosen option", key => {
    const { press, active } = setup();
    press(key);
    expect(active()).toBe("png");
  });

  it("moves with arrows, Home and End, chooses with Enter or Space and returns the focus", () => {
    const { trigger, press, active, onChange } = setup();
    trigger.focus();
    press("Enter");
    press("ArrowDown");
    expect(active()).toBe("webp");
    press("End");
    press("ArrowDown");
    expect(active()).toBe("pad");
    press("Home");
    press("ArrowUp");
    expect(active()).toBe("jpeg");
    expect(onChange).not.toHaveBeenCalled();
    press("Enter");
    expect(onChange.mock.calls).toEqual([["jpeg"]]);
    expect(isOpen()).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(trigger.textContent).toBe("JPEG");
    press(" ");
    press(" ");
    expect(isOpen()).toBe(false);
    expect(onChange).toHaveBeenCalledOnce();
  });

  it("chooses with the pointer", () => {
    const { trigger, onChange } = setup();
    fireEvent.click(trigger);
    // Pressing the mouse in the list must not take the focus from the trigger.
    expect(fireEvent.mouseDown(screen.getByRole("option", { name: "WebP" }))).toBe(false);
    fireEvent.click(screen.getByRole("option", { name: "WebP" }));
    expect(onChange.mock.calls).toEqual([["webp"]]);
    expect(document.activeElement).toBe(trigger);
  });

  it("opens on press, so a trigger that moves before the release still opens, and toggles once per click", () => {
    const { trigger } = setup();
    fireEvent.mouseDown(trigger, { button: 2 });
    expect(isOpen()).toBe(false);
    fireEvent.mouseDown(trigger);
    expect(isOpen()).toBe(true);
    expect(document.activeElement).toBe(trigger);
    fireEvent.mouseUp(trigger);
    fireEvent.click(trigger);
    expect(isOpen()).toBe(true);
    fireEvent.mouseDown(trigger);
    fireEvent.mouseUp(trigger);
    fireEvent.click(trigger);
    expect(isOpen()).toBe(false);
  });

  it("closes with Escape without telling the surrounding dialog, and with Tab without holding the focus", () => {
    const { press, onOuterKey, onChange } = setup();
    press("Enter");
    press("ArrowDown");
    expect(press("Escape")).toBe(false);
    expect(isOpen()).toBe(false);
    expect(onOuterKey).not.toHaveBeenCalled();
    press("Escape");
    expect(onOuterKey).toHaveBeenCalledOnce();
    press("Enter");
    expect(press("Tab")).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("closes on an outside press, blur, resize and when its fieldset is locked", () => {
    const { trigger, relock } = setup();
    fireEvent.click(trigger);
    fireEvent.pointerDown(screen.getByRole("option", { name: "WebP" }));
    fireEvent.pointerDown(screen.getByText("포맷"));
    expect(isOpen()).toBe(true);
    fireEvent.pointerDown(screen.getByRole("button", { name: "밖" }));
    expect(isOpen()).toBe(false);
    fireEvent.click(trigger);
    fireEvent.blur(trigger);
    expect(isOpen()).toBe(false);
    fireEvent.click(trigger);
    fireEvent(window, new Event("resize"));
    expect(isOpen()).toBe(false);
    fireEvent.click(trigger);
    relock();
    expect(isOpen()).toBe(false);
  });

  it("closes when scrolling moves the trigger, not when something else scrolls", () => {
    const { trigger } = setup();
    fireEvent.click(trigger);
    fireEvent.scroll(screen.getByRole("listbox"));
    expect(isOpen()).toBe(true);
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 40, 100, 28));
    fireEvent.scroll(document);
    expect(isOpen()).toBe(false);
  });

  it("jumps to typed text and steps through options sharing a letter", () => {
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    const { press, active, onChange } = setup();
    press("w");
    expect(active()).toBe("webp");
    vi.mocked(Date.now).mockReturnValue(5_000);
    press("p");
    expect(active()).toBe("pad");
    press("p");
    expect(active()).toBe("png");
    vi.mocked(Date.now).mockReturnValue(9_000);
    for (const key of "원본 유") press(key);
    expect(active()).toBe("keep");
    expect(isOpen()).toBe(true);
    press("f", { ctrlKey: true });
    expect(active()).toBe("keep");
    // After moving on, Space chooses again instead of extending the typed text.
    press("ArrowUp");
    press(" ");
    expect(onChange.mock.calls).toEqual([["webp"]]);
  });

  it.each([{ disabled: true }, { locked: true }])("stays closed while unavailable: %j", props => {
    const { trigger } = setup(props);
    expect(trigger.matches(":disabled")).toBe(true);
    fireEvent.click(trigger);
    expect(isOpen()).toBe(false);
  });

  it.each([
    ["below the trigger", new DOMRect(20, 100, 120, 28), { side: "bottom", top: "132px", left: "20px" }],
    ["above it near the bottom edge", new DOMRect(20, 700, 120, 28), { side: "top", top: "496px", left: "20px" }],
    ["inside the right edge", new DOMRect(960, 100, 60, 28), { side: "bottom", top: "132px", left: "816px" }],
  ])("opens %s", (_name, rect, expected) => {
    // jsdom has a 1024×768 window and no layout.
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(200);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(200);
    const { trigger } = setup();
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(rect);
    fireEvent.click(trigger);
    const list = screen.getByRole("listbox");
    expect({ side: list.dataset.side, top: list.style.top, left: list.style.left }).toEqual(expected);
    expect(list.style.maxHeight).toBe("200px");
  });

  it("opens inside its modal dialog, because the rest of the page is inert", () => {
    render(<dialog open><Select label="단축키" value="jpeg" options={options} onChange={vi.fn()} /></dialog>);
    fireEvent.click(screen.getByRole("combobox", { name: "단축키" }));
    expect(screen.getByRole("listbox").closest("dialog")).toBeTruthy();
  });
});
