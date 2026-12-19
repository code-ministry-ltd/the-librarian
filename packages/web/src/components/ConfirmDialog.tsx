// Native `<dialog>` confirmation modal following modern-web-guidance `dialog`:
// - Uses `showModal()` (browser handles inert background, top layer, focus return, Esc).
// - Zero redundant `role="dialog"` or `aria-modal`.
// - `autoFocus` sits on the safe Cancel button for destructive confirmations.

import { useEffect, useId, useRef } from "react";

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel?: string;
  destructive?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel = "Cancel",
  destructive = false,
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open && !el.open) {
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      className="rr-dialog"
      aria-labelledby={titleId}
      onCancel={(e) => {
        if (busy) e.preventDefault();
      }}
      onClose={() => {
        const el = dialogRef.current;
        if (el) el.returnValue = "";
        onCancel();
      }}
    >
      <div className="rr-dialog-head">
        <h2 id={titleId} style={{ fontSize: "1.15rem" }}>
          {title}
        </h2>
      </div>
      <div className="rr-dialog-body">
        <p style={{ margin: 0 }}>{description}</p>
      </div>
      <div className="rr-dialog-foot">
        <button type="button" className="rr-btn" autoFocus disabled={busy} onClick={onCancel}>
          {cancelLabel}
        </button>
        <button
          type="button"
          className={`rr-btn ${destructive ? "rr-btn-danger" : "rr-btn-primary"}`}
          disabled={busy}
          onClick={onConfirm}
        >
          {busy ? "Working…" : confirmLabel}
        </button>
      </div>
    </dialog>
  );
}
