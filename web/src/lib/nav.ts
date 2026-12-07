import type { MouseEvent } from "react";

/** The current route: path plus query, e.g. "/?c=place&q=eiff". */
export const here = () => location.pathname + location.search;

/** Moves to a same-site path without a page load. `replace` swaps the current history entry instead of adding one. */
export function navigate(to: string, { replace = false }: { replace?: boolean } = {}) {
  if (to === here()) return;
  history[replace ? "replaceState" : "pushState"](null, "", to);
  dispatchEvent(new PopStateEvent("popstate"));
}

/** True for an unmodified primary-button click (not opening a new tab/window). */
export function isPlainClick(
  e: Pick<MouseEvent<HTMLAnchorElement>, "defaultPrevented" | "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
): boolean {
  return !e.defaultPrevented && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

/**
 * onClick for in-app links: plain clicks navigate in place and return true; cmd/ctrl/shift/middle
 * clicks keep the browser's default (a new tab or window) and return false.
 */
export function follow(e: MouseEvent<HTMLAnchorElement>): boolean {
  if (!isPlainClick(e)) return false;
  e.preventDefault();
  navigate(e.currentTarget.getAttribute("href")!);
  return true;
}
