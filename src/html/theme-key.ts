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
