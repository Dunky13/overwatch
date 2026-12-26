import { Link } from "react-router";
import type { PageFilter } from "./nav.ts";

/** The parts of one page, each with its own address, under the page's title. */
export function PageFilters({
  label,
  filters,
  current,
  counts = {},
}: {
  label: string;
  filters: readonly PageFilter[];
  current: string;
  /** Undefined where the answer is not in yet. */
  counts?: Record<string, number | undefined> | undefined;
}) {
  return (
    <nav className="seg seg-wrap ct-filters" aria-label={label}>
      {filters.map((f) => {
        const count = counts[f.id];
        return (
          <Link key={f.id} to={f.to} state={{ part: true }} aria-current={f.id === current ? "page" : undefined}>
            {f.label}
            {count === undefined ? null : ` ${count}`}
          </Link>
        );
      })}
    </nav>
  );
}
