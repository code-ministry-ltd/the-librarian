// Reading Room EmptyState: copper gilt inner rule + Librarian mark + editorial copy.

import type { ReactNode } from "react";
import type { ColorScheme } from "../lib/theme.js";

export interface EmptyStateProps {
  theme: ColorScheme;
  title: string;
  body: string;
  action?: ReactNode;
}

export function EmptyState({ theme, title, body, action }: EmptyStateProps) {
  const markSrc =
    theme === "dark" ? "/brand/librarian-mark-teal.svg" : "/brand/librarian-mark-light.svg";

  return (
    <div className="rr-empty">
      <div className="rr-empty-inner">
        <img src={markSrc} alt="" aria-hidden="true" className="rr-empty-mark" />
        <h2 style={{ fontSize: "1.2rem" }}>{title}</h2>
        <p className="rr-muted" style={{ margin: 0, maxWidth: "42ch" }}>
          {body}
        </p>
        {action ? <div style={{ marginTop: 6 }}>{action}</div> : null}
      </div>
    </div>
  );
}
