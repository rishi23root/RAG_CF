"use client";

import { useEffect, useState } from "react";

const KEY = "rag-theme";

/** Switches the whole app between the dark and light themes. The choice is kept on this browser. */
export function ThemeToggle() {
  const [dark, setDark] = useState(true);

  useEffect(() => {
    setDark(document.documentElement.classList.contains("dark"));
  }, []);

  function toggle() {
    const next = !document.documentElement.classList.contains("dark");
    document.documentElement.classList.toggle("dark", next);
    try {
      localStorage.setItem(KEY, next ? "dark" : "light");
    } catch {
      // A private browser can refuse storage. The class still applies for this page.
    }
    setDark(next);
  }

  return (
    <button
      type="button"
      aria-pressed={dark}
      onClick={toggle}
      className="rounded-md border bg-background px-3 py-1.5 text-sm font-medium text-foreground outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
    >
      {dark ? "Light mode" : "Dark mode"}
    </button>
  );
}
