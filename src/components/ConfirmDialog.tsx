import { useEffect, useId, useRef, type ReactNode } from "react";
import { useI18n } from "../lib/i18n";
import { Icon } from "./Icon";
import "../styles/inspector.css";

export function Modal({ title, children, onClose, className = "", descriptionId }: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  className?: string;
  descriptionId?: string;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current!;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    // showModal() focuses the first focusable element (the close ×); move focus to the intended field or safe button.
    dialog.querySelector<HTMLElement>("[data-autofocus]")?.focus();
    return () => {
      if (typeof dialog.close === "function") dialog.close();
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  return (
    <dialog ref={ref} className={`workbench-dialog ${className}`} aria-labelledby={titleId} aria-describedby={descriptionId}
      onCancel={event => { event.preventDefault(); onClose(); }}>
      <header className="dialog-heading">
        <h2 id={titleId}>{title}</h2>
        <button type="button" className="dialog-close pb-icon-btn" aria-label={t("common.close")} title={t("common.closeEsc")} onClick={onClose}>
          <Icon name="x" size={16} /></button>
      </header>
      {children}
    </dialog>
  );
}

export function ConfirmDialog({ title, message, confirmLabel, danger = false, cancelLabel, onConfirm, onClose }: {
  title: string;
  message: string;
  confirmLabel?: string;
  /** Destructive confirmation (stop, replace, delete): the confirm button turns critical instead of accent. */
  danger?: boolean;
  cancelLabel?: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const descriptionId = useId();
  return (
    <Modal title={title} onClose={onClose} className="confirm-dialog" descriptionId={descriptionId}>
      <p className="confirm-message" id={descriptionId}>{message}</p>
      <footer className="dialog-actions">
        <button type="button" className="pb-btn" autoFocus data-autofocus onClick={onClose}>{cancelLabel ?? t("common.cancel")}</button>
        <button type="button" className={"ins-primary pb-btn " + (danger ? "pb-btn--danger-solid" : "pb-btn--accent")}
          onClick={onConfirm}>{confirmLabel ?? t("common.confirm")}</button>
      </footer>
    </Modal>
  );
}
