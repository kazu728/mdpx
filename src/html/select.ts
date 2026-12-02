/**
 * Chrome on macOS opens a closed select's list on the arrow keys, and the list never shows in the
 * screencast. So the arrows step the value as Chrome does elsewhere.
 */
export function stepSelectByArrows(): void {
  const directions: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 };
  window.addEventListener("keydown", (event) => {
    const select = event.composedPath()[0];
    const direction = directions[event.key];
    if (!direction || !event.isTrusted || event.defaultPrevented || !(select instanceof HTMLSelectElement)) return;
    if (select.multiple || select.size > 1 || getComputedStyle(select).appearance === "base-select") return;
    event.preventDefault();
    const { options } = select;
    for (let i = select.selectedIndex + direction; i >= 0 && i < options.length; i += direction) {
      const option = options[i]!;
      if (option.matches(":disabled") || getComputedStyle(option).display === "none") continue;
      select.selectedIndex = i;
      select.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      select.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
  });
}
