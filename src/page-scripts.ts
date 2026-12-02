/**
 * Takes the `t` key from the page and reports it through the binding, unless it is being typed into
 * the page. It runs ahead of the page's own scripts, and the focus is the one the key arrives at.
 */
export function takeThemeKey(binding: string): void {
  let taken = false;
  const take = (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  function typing(): boolean {
    let element = document.activeElement;
    while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
    return element?.matches(":read-write") ?? false;
  }
  window.addEventListener(
    "keydown",
    (event) => {
      taken = event.key === "t" && event.isTrusted && !event.ctrlKey && !typing();
      if (!taken) return;
      take(event);
      (globalThis as unknown as Record<string, (payload: string) => void>)[binding]!("");
    },
    true,
  );
  window.addEventListener("keyup", (event) => taken && event.key === "t" && take(event), true);
}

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

/**
 * A wheel turned past the end leaves Chrome a bounce to play, which moves the page at the next click
 * once a script has scrolled it elsewhere. In a frame this would also keep the wheel from the page around it.
 */
export function stopBounce(): void {
  if (window !== window.top) return;
  const style = new CSSStyleSheet();
  style.replaceSync(":where(:root) { overscroll-behavior: none }");
  document.adoptedStyleSheets.push(style);
}

export function restoreScroll(path: string, x: number, y: number, quietMs: number): void {
  if (window !== window.top || location.pathname !== path) return;
  const input = ["wheel", "mousedown", "keydown"];
  let loaded = false;
  let height = -1;
  let changedAt = 0;
  let frame = 0;
  const stop = () => {
    cancelAnimationFrame(frame);
    for (const type of input) removeEventListener(type, stop, true);
  };
  const step = (now: number) => {
    const current = document.scrollingElement?.scrollHeight ?? 0;
    if (current !== height) {
      height = current;
      changedAt = now;
    }
    scrollTo({ left: x, top: y, behavior: "instant" });
    const there = Math.abs(scrollX - x) < 1 && Math.abs(scrollY - y) < 1;
    if (loaded && (there || now - changedAt > quietMs)) stop();
    else frame = requestAnimationFrame(step);
  };
  addEventListener("load", () => (loaded = true), { once: true });
  for (const type of input) addEventListener(type, stop, true);
  frame = requestAnimationFrame(step);
}
