import type { ReactNode } from "react";
import { useLocation } from "react-router";
import { useDismissable } from "./dismiss.ts";

/** The less used actions of a list row, behind one button. Children are `<li>`s. */
export function RowMenu({ label, children }: { label: string; children: ReactNode }) {
  const ref = useDismissable(useLocation().pathname);
  return (
    <details className="row-menu" ref={ref}>
      <summary className="btn" aria-label={label}>
        Actions
      </summary>
      <ul>{children}</ul>
    </details>
  );
}
