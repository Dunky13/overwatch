import { useEffect, useRef } from "react";

// A <details> menu stays open until its summary is clicked again; close it like a menu: on a click
// outside, when keyboard focus leaves it, on Escape from inside it (focus back on the summary) and after navigating.
export function useDismissable(pathname: string) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.open = false;
  }, [pathname]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const close = () => {
      el.open = false;
    };
    const onDown = (e: PointerEvent) => {
      if (el.open && e.target instanceof Node && !el.contains(e.target)) close();
    };
    const onFocusOut = (e: FocusEvent) => {
      if (el.open && e.relatedTarget instanceof Node && !el.contains(e.relatedTarget)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !el.open) return;
      const inside = document.activeElement instanceof Node && el.contains(document.activeElement);
      if (!inside && document.activeElement !== document.body) return;
      close();
      if (inside) el.querySelector("summary")?.focus();
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    el.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
      el.removeEventListener("focusout", onFocusOut);
    };
  }, []);
  return ref;
}
