import { useEffect, useState } from "react";

export type ThemeChoice = "system" | "light" | "dark";
const KEY = "ow-theme";

function read(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === "light" || v === "system" ? v : "dark";
  } catch {
    return "dark";
  }
}

// Dark canvas by default. body[data-theme] overrides prefers-color-scheme; "system" removes the attribute.
export function useTheme(): [ThemeChoice, () => void] {
  const [choice, setChoice] = useState<ThemeChoice>(read);
  useEffect(() => {
    if (choice === "system") delete document.body.dataset.theme;
    else document.body.dataset.theme = choice;
    try {
      localStorage.setItem(KEY, choice);
    } catch {
      // storage unavailable: the choice just lasts for this page view
    }
  }, [choice]);
  const next = () => setChoice((c) => (c === "dark" ? "light" : c === "light" ? "system" : "dark"));
  return [choice, next];
}
