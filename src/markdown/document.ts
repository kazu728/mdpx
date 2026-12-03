export interface DocumentConfig {
  mermaidJs: string;
  nonce: string;
  followingBinding: string;
  markMs: number;
}

export interface MarkdownDocument {
  /** Takes the HTML to show next, and returns the URLs of the local images in it. */
  prepare(html: string): string[];
  /** Shows what was prepared, with the version of each of those images, and says whether that changed the page. */
  show(versions: string[]): boolean;
}

declare global {
  interface Window {
    __pagecatDocument?: MarkdownDocument;
  }
}

declare const mermaid: {
  initialize(config: { startOnLoad: boolean; theme: string }): void;
  run(options: { nodes: Element[] }): Promise<void>;
};

/**
 * Runs in the page. Each top-level node is keyed by its HTML, and showing a new version of the file
 * keeps every node whose key is still there, so whatever the reader opened inside it stays open, and
 * Chrome's scroll anchoring keeps the reader's place when nodes above change.
 */
export function startDocument(config: DocumentConfig): void {
  const article = document.querySelector("article")!;
  const dark = matchMedia("(prefers-color-scheme: dark)");

  let mermaidLoad: Promise<void> | null = null;
  let mermaidTheme: string | null = null;
  let drawing: Promise<void> = Promise.resolve();

  function loadMermaid(): Promise<void> {
    return (mermaidLoad ??= new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = config.mermaidJs;
      script.nonce = config.nonce;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error("mermaid failed to load"));
      document.head.appendChild(script);
    }));
  }

  // Mermaid replaces a diagram's source with its SVG, so the source is kept to draw it again in another theme.
  async function drawStaleDiagrams(): Promise<void> {
    const theme = dark.matches ? "dark" : "default";
    const stale = Array.from(article.querySelectorAll<HTMLElement>("pre.mermaid")).filter((node) => node.dataset.theme !== theme);
    if (!stale.length) return;
    await loadMermaid();
    if (mermaidTheme !== theme) {
      mermaid.initialize({ startOnLoad: false, theme });
      mermaidTheme = theme;
    }
    for (const node of stale) {
      if (node.dataset.source === undefined) node.dataset.source = node.textContent;
      else {
        node.removeAttribute("data-processed");
        node.textContent = node.dataset.source;
      }
      node.dataset.theme = theme;
      try {
        await mermaid.run({ nodes: [node] });
      } catch {}
    }
  }

  function drawDiagrams(): void {
    drawing = drawing.then(drawStaleDiagrams).catch(() => {});
  }

  dark.addEventListener("change", drawDiagrams);

  const maxTop = () => document.scrollingElement!.scrollHeight - document.documentElement.clientHeight;
  const atEnd = () => scrollY >= maxTop() - 1;
  let following = false;
  let readerDown = false;

  function follow(on: boolean): void {
    if (on === following) return;
    following = on;
    (window as unknown as Record<string, (on: boolean) => void>)[config.followingBinding]!(on);
  }

  function keepEnd(): void {
    if (following) scrollTo({ top: maxTop(), behavior: "instant" });
  }

  // The reader's own scrolling starts following when it goes down to the end, and stops it when it
  // goes up. Chrome may have scrolled before the wheel event arrives, so the way is taken from the
  // input. A click stops following too: what it opens near the end would be pulled up out of view,
  // and a drag of the scrollbar may then go down to the end.
  function readerScrolls(down: boolean): void {
    if (!down) return follow(false);
    if (atEnd()) follow(true);
    else readerDown = true;
  }

  function jump(top: number, down: boolean): void {
    readerDown = false;
    scrollTo({ top, behavior: "instant" });
    follow(down && atEnd());
  }

  const half = () => Math.floor(document.documentElement.clientHeight / 2);
  const jumps: Record<string, () => void> = {
    " ": () => jump(scrollY + half(), true),
    "Ctrl-d": () => jump(scrollY + half(), true),
    "Ctrl-u": () => jump(scrollY - half(), false),
    g: () => jump(0, false),
    G: () => jump(maxTop(), true),
  };
  const keyWays: Record<string, boolean> = { ArrowDown: true, PageDown: true, ArrowUp: false, PageUp: false };

  addEventListener(
    "keydown",
    (event) => {
      const jumpBy = jumps[event.ctrlKey ? `Ctrl-${event.key}` : event.key];
      if (jumpBy) {
        event.preventDefault();
        jumpBy();
      } else if (event.key in keyWays) readerScrolls(keyWays[event.key]!);
    },
    true,
  );
  addEventListener("wheel", (event) => event.deltaY && readerScrolls(event.deltaY > 0), true);
  addEventListener(
    "mousedown",
    () => {
      follow(false);
      readerDown = true;
    },
    true,
  );
  addEventListener("scrollend", () => {
    if (!readerDown) return;
    readerDown = false;
    follow(atEnd());
  });
  new ResizeObserver(keepEnd).observe(article);
  addEventListener("resize", keepEnd);

  // Nothing in a template loads or runs, so its images can be pointed at their files before they are shown.
  const template = document.createElement("template");
  let images: { element: Element; url: URL }[] = [];
  const keys = new WeakMap<Node, string>();

  // The math and the code are styled by pagecat itself.
  const STYLED = ".katex, .shiki";

  function dropStyles(content: DocumentFragment): void {
    for (const element of content.querySelectorAll("style, script, meta, base, link, title")) element.remove();
    for (const element of content.querySelectorAll("[style]")) if (!element.closest(STYLED)) element.removeAttribute("style");
  }

  const named = new WeakSet<Element>();

  // The ids are left out of the keys, since a heading added above can change the number at the end of one.
  function nameHeadings(): void {
    const count = new Map<string, number>();
    for (const heading of article.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
      const id = heading.textContent!.toLowerCase().replace(/[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\- ]/gu, "").replaceAll(" ", "-");
      const same = count.get(id) ?? 0;
      count.set(id, same + 1);
      if (heading.id && !named.has(heading)) continue;
      heading.id = same ? `${id}-${same}` : id;
      named.add(heading);
    }
  }

  function localUrl(src: string): URL | null {
    try {
      const url = new URL(src, document.baseURI);
      return url.protocol === "file:" ? url : null;
    } catch {
      return null;
    }
  }

  // White space between blocks keeps inline ones apart, and is no block itself.
  const isBlock = (node: Node) =>
    node.nodeType === Node.ELEMENT_NODE || (node.nodeType === Node.TEXT_NODE && node.textContent!.trim() !== "");

  // A block whose content changed is made anew. Where new blocks take the places of as many old
  // ones between the same kept blocks, each is taken for the one it replaces, and the reader's
  // state in it carries over: what was opened stays open, and what was scrolled sideways stays there.
  function counterparts(old: Node[], blocks: Node[], kept: Set<Node>): [Node, Node][] {
    const runs = (list: Node[]) => {
      const byAnchor = new Map<Node | null, Node[]>();
      let anchor: Node | null = null;
      for (const node of list) {
        if (kept.has(node)) anchor = node;
        else if (byAnchor.has(anchor)) byAnchor.get(anchor)!.push(node);
        else byAnchor.set(anchor, [node]);
      }
      return byAnchor;
    };
    const before = runs(old);
    const pairs: [Node, Node][] = [];
    for (const [anchor, fresh] of runs(blocks)) {
      const gone = before.get(anchor);
      if (gone?.length === fresh.length) fresh.forEach((node, i) => pairs.push([gone[i]!, node]));
    }
    return pairs;
  }

  function within<E extends Element>(node: Node, selector: string): E[] {
    if (!(node instanceof Element)) return [];
    const inside = Array.from(node.querySelectorAll<E>(selector));
    return node.matches(selector) ? [node as E, ...inside] : inside;
  }

  function alike<E extends Element>([from, to]: [Node, Node], selector: string): [E, E][] {
    const [a, b] = [within<E>(from, selector), within<E>(to, selector)];
    return a.length === b.length ? a.map((element, i) => [element, b[i]!]) : [];
  }

  function markChanged(node: Node): void {
    if (!(node instanceof Element)) return;
    node.classList.add("pagecat-changed");
    setTimeout(() => node.classList.remove("pagecat-changed"), config.markMs);
  }

  window.__pagecatDocument = {
    prepare(html) {
      template.innerHTML = html;
      dropStyles(template.content);
      images = Array.from(template.content.querySelectorAll("img[src]"), (element) => ({
        element,
        url: localUrl(element.getAttribute("src")!),
      })).filter((image): image is (typeof images)[number] => image.url !== null);
      return images.map(({ url }) => url.href);
    },
    show(versions) {
      // A document reuses an image it has loaded by URL, so the URL carries the version of the file:
      // a file changed on disk is loaded anew, and an unchanged one is not.
      images.forEach(({ element, url }, i) => {
        url.searchParams.set("pagecat", versions[i]!);
        element.setAttribute("src", url.href);
      });
      const old = Array.from(article.childNodes);
      const oldBlocks = old.filter(isBlock);
      const pool = new Map<string, Node[]>();
      for (const node of oldBlocks) {
        const key = keys.get(node)!;
        const list = pool.get(key);
        if (list) list.push(node);
        else pool.set(key, [node]);
      }
      const nodes = Array.from(template.content.childNodes, (node: Node) => {
        if (!isBlock(node)) return node;
        const key = node instanceof Element ? node.outerHTML : node.textContent!;
        const live = pool.get(key)?.shift();
        if (!live) keys.set(node, key);
        return live ?? node;
      });
      const blocks = nodes.filter(isBlock);
      const kept = new Set(blocks.filter((node) => node.parentNode === article));
      const pairs = counterparts(oldBlocks, blocks, kept);
      for (const [a, b] of pairs.flatMap((pair) => alike<HTMLDetailsElement>(pair, "details"))) b.open = a.open;
      const sideways = pairs
        .flatMap((pair) => alike(pair, "table, pre, .katex-display"))
        .filter(([a]) => a.scrollLeft > 0)
        .map(([a, b]) => [b, a.scrollLeft] as const);
      let changed = kept.size !== oldBlocks.length || kept.size !== blocks.length;
      for (const node of old) if (!kept.has(node)) node.remove();
      let cursor: ChildNode | null = article.firstChild;
      for (const node of nodes) {
        if (node === cursor) cursor = cursor.nextSibling;
        else {
          article.insertBefore(node, cursor);
          changed ||= isBlock(node);
        }
      }
      nameHeadings();
      for (const [element, left] of sideways) element.scrollLeft = left;
      if (oldBlocks.length) for (const node of blocks) if (!kept.has(node)) markChanged(node);
      keepEnd();
      drawDiagrams();
      return changed;
    },
  };
}
