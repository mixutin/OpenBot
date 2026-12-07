export type ThemePref = "system" | "dark" | "light";

const KEY = "openbot.theme";
const media = typeof matchMedia !== "undefined" ? matchMedia("(prefers-color-scheme: light)") : null;

export function getThemePref(): ThemePref {
  const v = localStorage.getItem(KEY);
  return v === "dark" || v === "light" ? v : "system";
}

function apply(pref: ThemePref) {
  const theme = pref === "system" ? (media?.matches ? "light" : "dark") : pref;
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "light" ? "#F5F6F8" : "#15181D");
}

export function setThemePref(pref: ThemePref): void {
  if (pref === "system") localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, pref);
  apply(pref);
}

export function initTheme(): void {
  apply(getThemePref());
  media?.addEventListener("change", () => {
    if (getThemePref() === "system") apply("system");
  });
}
