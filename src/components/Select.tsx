import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "./Icon";

export type SelectOption<T extends string = string> = { value: T; label: string };

type SelectProps<T extends string> = {
  /** Accessible name; the chosen option is announced as the value. */
  label: string;
  value: T;
  options: readonly SelectOption<T>[];
  /** Called only when the choice changes. */
  onChange: (value: T) => void;
  /** Shown inside the trigger, before the chosen option. */
  icon?: IconName;
  id?: string;
  className?: string;
  title?: string;
  disabled?: boolean;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
};

/** jsdom hides every `popover` element but cannot show one. */
const hasPopover = typeof HTMLElement.prototype.showPopover === "function";
const GAP = 4, MARGIN = 8, MAX_HEIGHT = 320, TYPING_MS = 600;

/** Puts the list under its trigger, or above it when that side has more room, always inside the window. */
function place(list: HTMLElement, trigger: DOMRect) {
  list.style.minWidth = `${Math.min(trigger.width, innerWidth - 2 * MARGIN)}px`;
  list.style.maxWidth = `${innerWidth - 2 * MARGIN}px`;
  list.style.maxHeight = "none";
  const below = innerHeight - trigger.bottom - GAP - MARGIN, above = trigger.top - GAP - MARGIN;
  const wanted = Math.min(list.offsetHeight, MAX_HEIGHT);
  const up = wanted > below && above > below;
  const height = Math.max(0, Math.min(wanted, up ? above : below));
  list.style.maxHeight = `${height}px`;
  list.style.top = `${up ? trigger.top - GAP - height : trigger.bottom + GAP}px`;
  list.style.left = `${Math.max(MARGIN, Math.min(trigger.left, innerWidth - MARGIN - list.offsetWidth))}px`;
  list.dataset.side = up ? "top" : "bottom";
}

/** Select-only combobox (WAI-ARIA APG). Focus stays on the trigger; the list is a popover in the top layer. */
export function Select<T extends string>({ label, value, options, onChange, icon, className = "", disabled, ...rest }: SelectProps<T>) {
  const listId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const typed = useRef({ text: "", at: 0 });
  const pressed = useRef(false);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const selected = options.findIndex(option => option.value === value);
  const close = () => setOpen(false);

  function show(index = Math.max(0, selected)) {
    setActive(index);
    setOpen(true);
  }
  function choose(index: number) {
    close();
    trigger.current?.focus({ preventScroll: true });
    const option = options[index];
    if (option && option.value !== value) onChange(option.value);
  }

  useLayoutEffect(() => {
    const node = list.current, button = trigger.current;
    if (!open || !node || !button) return;
    // The top layer keeps the list above modal dialogs and outside every scrolling parent.
    if (hasPopover) node.showPopover();
    const anchor = button.getBoundingClientRect();
    place(node, anchor);

    // Pressing the field's own label counts as pressing the trigger, which toggles the list by itself.
    const field = button.closest("label") ?? button;
    const onPointerDown = (event: PointerEvent) => {
      if (event.target instanceof Node && !node.contains(event.target) && !field.contains(event.target)) setOpen(false);
    };
    const onScroll = () => {
      const now = button.getBoundingClientRect();
      if (Math.abs(now.top - anchor.top) > 1 || Math.abs(now.left - anchor.left) > 1) setOpen(false);
    };
    const onResize = () => setOpen(false);
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  useLayoutEffect(() => {
    const node = list.current, option = node?.children[active];
    if (!open || !node || !(option instanceof HTMLElement)) return;
    const top = option.offsetTop - GAP, bottom = option.offsetTop + option.offsetHeight + GAP;
    if (top < node.scrollTop) node.scrollTop = top;
    else if (bottom > node.scrollTop + node.clientHeight) node.scrollTop = bottom - node.clientHeight;
  }, [open, active]);

  // A surrounding fieldset can lock the trigger while the list is open (a batch starts).
  useEffect(() => { if (open && trigger.current?.matches(":disabled")) setOpen(false); });

  /** Index of the option the typed text points at, or -1. Repeating one letter steps through its matches. */
  function typeahead(key: string) {
    const now = Date.now();
    const text = (now - typed.current.at < TYPING_MS ? typed.current.text : "") + key.toLocaleLowerCase();
    typed.current = { text, at: now };
    const repeated = [...text].every(char => char === text[0]);
    const search = repeated ? text[0] : text;
    const from = (open ? active : Math.max(0, selected)) + (repeated ? 1 : 0);
    for (let i = 0; i < options.length; i++) {
      const index = (from + i) % options.length;
      if (options[index].label.toLocaleLowerCase().startsWith(search)) return index;
    }
    return -1;
  }

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const { key } = event;
    if (event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    if (event.altKey && key !== "ArrowDown" && key !== "ArrowUp") return;
    const typing = key.length === 1 && (key !== " " || (!!typed.current.text && Date.now() - typed.current.at < TYPING_MS));
    const last = options.length - 1;
    if (typing) {
      const match = typeahead(key);
      if (open) { if (match >= 0) setActive(match); }
      else show(match >= 0 ? match : undefined);
    } else if (!open) {
      typed.current.text = "";
      if (key === "Home") show(0);
      else if (key === "End") show(last);
      else if (["Enter", " ", "ArrowDown", "ArrowUp"].includes(key)) show();
      else return;
    } else {
      typed.current.text = "";
      if (key === "Enter" || key === " " || (key === "ArrowUp" && event.altKey)) choose(active);
      else if (key === "Escape") close();
      else if (key === "ArrowDown") setActive(Math.min(last, active + 1));
      else if (key === "ArrowUp") setActive(Math.max(0, active - 1));
      else if (key === "Home" || key === "PageUp") setActive(0);
      else if (key === "End" || key === "PageDown") setActive(last);
      else return;
    }
    // Handled here: a surrounding dialog must not also close, and window shortcuts must not run.
    event.preventDefault();
    event.stopPropagation();
  }

  /** Opens on press, like a native select. Leaving another field can show its error and move this one before the
   * button is released, and then no click arrives. Focusing here puts that move and the list in one render. */
  function onMouseDown(event: MouseEvent<HTMLButtonElement>) {
    if (event.button !== 0 || event.currentTarget.matches(":disabled")) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    pressed.current = true;
    window.addEventListener("mouseup", () => setTimeout(() => { pressed.current = false; }), { once: true });
    if (open) close(); else show();
  }
  /** Clicks without a press of the trigger itself: its label and assistive technology. */
  function onClick() {
    if (pressed.current) return;
    if (open) close(); else show();
  }

  return <>
    <button {...rest} ref={trigger} type="button" role="combobox" className={`pb-select ${className}`} disabled={disabled} data-value={value}
      aria-label={label} aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? listId : undefined}
      aria-activedescendant={open ? `${listId}-${active}` : undefined}
      onMouseDown={onMouseDown} onClick={onClick} onKeyDown={onKeyDown} onBlur={close}>
      {icon && <Icon name={icon} size={15} />}
      <span className="pb-select-value">{options[selected]?.label}</span>
      <span className="pb-select-arrow" aria-hidden="true"><Icon name="down" size={12} /></span>
    </button>
    {open && createPortal(
      <div ref={list} id={listId} className="pb-select-list" role="listbox" aria-label={label} popover={hasPopover ? "manual" : undefined}
        // Focus stays on the trigger, also while the scrollbar is dragged.
        onMouseDown={event => event.preventDefault()}>
        {options.map((option, index) => <div key={option.value} id={`${listId}-${index}`} className="pb-select-option" role="option"
          aria-selected={index === selected} data-value={option.value} data-active={index === active || undefined}
          onPointerMove={() => { if (index !== active) setActive(index); }} onClick={() => choose(index)}>
          <span>{option.label}</span>
          {index === selected && <Icon name="check" size={14} />}
        </div>)}
      </div>,
      // Everything outside an open modal dialog is inert, so its lists have to live inside it. Elsewhere the list
      // joins the landmark of its trigger. Neither can clip it: a popover is drawn in the top layer.
      trigger.current?.closest("dialog, main, aside, section[aria-label]") ?? document.body)}
  </>;
}
