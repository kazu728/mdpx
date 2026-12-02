import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { Page as BrowserPage } from "puppeteer-core";
import { documentBaseUrl, renderDocument, type Block } from "../markdown.ts";
import type { Controls, Input, Key, ScrollDelta } from "../term.ts";
import { PAGE_BACKGROUND, type Theme } from "../theme.ts";
import {
  htmlControls,
  htmlKeys,
  launchPage,
  screencastApp,
  type HtmlApp,
  type HtmlSession,
  type ScreencastEvents,
  type ScreencastPage,
} from "./app.ts";
import type { FrameGeometry } from "./geometry.ts";
import type { KeyEvent, MouseEvent } from "./input.ts";
import { HtmlPage } from "./page.ts";

const require = createRequire(import.meta.url);

const READY_TIMEOUT_MS = 15000;
const READY_POLL_MS = 20;
const FOLLOWING_BINDING = "__mdpxFollowing";
const MARK_MS = 1500;
const MARK_COLOR = "#2f81f7";
const ARTICLE_MAX_WIDTH_CSS = 980;

const SCROLL_KEYS: Record<string, ScrollDelta> = {
  " ": { kind: "halfpage", dir: 1 },
  "\x04": { kind: "halfpage", dir: 1 },
  "\x15": { kind: "halfpage", dir: -1 },
  g: { kind: "top" },
  G: { kind: "bottom" },
};

function markdownKeys(input: Input): Key {
  if (input.type === "char") {
    if (input.char === "q") return { type: "quit" };
    const delta = SCROLL_KEYS[input.char];
    if (delta) return { type: "scroll", delta };
  }
  return htmlKeys(input);
}

export const markdownControls: Controls = { modes: htmlControls.modes, keymap: markdownKeys };

declare global {
  interface Window {
    __mdpxDocument?: {
      sync(blocks: readonly Block[], theme: Theme, mark: boolean): Promise<boolean>;
      scroll(delta: ScrollDelta): boolean;
    };
  }
}

/**
 * Runs in the page. Each block sits in a wrapper keyed by its content, and a sync keeps every
 * wrapper whose key is still there, so whatever the reader opened inside it stays open, and
 * Chrome's scroll anchoring keeps the reader's place when blocks above change.
 */
const RUNTIME = String.raw`
(function (config) {
  const article = document.querySelector("article.markdown-body");
  let mermaidLoad = null;
  let mermaidTheme = null;
  let drawing = Promise.resolve();
  function loadMermaid() {
    return (mermaidLoad ??= new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = config.mermaidJs;
      s.nonce = config.nonce;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error("mermaid failed to load"));
      document.head.appendChild(s);
    }));
  }
  // Mermaid replaces a diagram's source with its SVG, so the source is kept to draw it again in another theme.
  async function drawDiagrams(theme) {
    const stale = Array.from(article.querySelectorAll("pre.mermaid")).filter((node) => node.dataset.theme !== theme);
    if (!stale.length) return;
    await loadMermaid();
    if (mermaidTheme !== theme) {
      mermaid.initialize({ startOnLoad: false, theme: theme === "dark" ? "dark" : "default" });
      mermaidTheme = theme;
    }
    for (const node of stale) {
      if (node.dataset.source === undefined) node.dataset.source = node.textContent;
      else {
        node.removeAttribute("data-processed");
        node.textContent = node.dataset.source;
      }
      node.dataset.theme = theme;
      try { await mermaid.run({ nodes: [node] }); } catch (e) {}
    }
  }
  // Both styles stay loaded, and the media of each says which applies: a style enabled again is
  // loaded anew, and the page would be painted without it until then.
  const styles = {};
  for (const theme of ["light", "dark"]) {
    const link = document.getElementById("mdpx-" + theme);
    styles[theme] = link.sheet ? Promise.resolve() : new Promise((resolve) => (link.onload = link.onerror = resolve));
  }
  async function applyTheme(theme) {
    await styles[theme];
    for (const other of ["light", "dark"]) document.getElementById("mdpx-" + other).media = other === theme ? "all" : "not all";
    document.documentElement.style.background = config.background[theme];
  }
  const maxTop = () => document.scrollingElement.scrollHeight - document.documentElement.clientHeight;
  const atEnd = () => scrollY >= maxTop() - 1;
  let following = false;
  let readerDown = false;
  function follow(on) {
    if (on === following) return;
    following = on;
    window[config.followingBinding](on);
  }
  function keepEnd() {
    if (following) scrollTo({ top: maxTop(), behavior: "instant" });
  }
  // The reader's own scrolling starts following when it goes down to the end, and stops it when it
  // goes up. Chrome may have scrolled before the wheel event arrives, so the way is taken from the
  // input. A click stops following too: what it opens near the end would be pulled up out of view,
  // and a drag of the scrollbar may then go down to the end.
  function readerScrolls(down) {
    if (!down) return follow(false);
    if (atEnd()) follow(true);
    else readerDown = true;
  }
  const keyWays = { ArrowDown: true, PageDown: true, ArrowUp: false, PageUp: false };
  addEventListener("wheel", (event) => event.deltaY && readerScrolls(event.deltaY > 0), true);
  addEventListener("keydown", (event) => event.key in keyWays && readerScrolls(keyWays[event.key]), true);
  addEventListener("mousedown", () => {
    follow(false);
    readerDown = true;
  }, true);
  addEventListener("scrollend", () => {
    if (!readerDown) return;
    readerDown = false;
    follow(atEnd());
  });
  new ResizeObserver(keepEnd).observe(article);
  addEventListener("resize", keepEnd);
  // The base URL is the Markdown file's directory, where a link to a fragment would lead.
  document.addEventListener("click", (event) => {
    const href = event.target.closest?.("a[href]")?.getAttribute("href");
    if (!href?.startsWith("#")) return;
    event.preventDefault();
    let id = href.slice(1);
    try { id = decodeURIComponent(id); } catch (e) {}
    if (!id) return scrollTo({ top: 0 });
    (document.getElementById(id) ?? document.getElementsByName(id)[0])?.scrollIntoView();
  });
  function createBlock(b) {
    // A template parses each block on its own, so a tag left open cannot take in the next, and
    // nothing in it loads or runs before the images are pointed at their files.
    const template = document.createElement("template");
    template.innerHTML = b.html;
    // A document reuses an image it has loaded by URL, so the URL carries the versions of the
    // block's image files: a file changed on disk is loaded anew, and an unchanged one is not.
    for (const img of template.content.querySelectorAll("img[src]")) {
      try {
        const url = new URL(img.getAttribute("src"), document.baseURI);
        if (url.protocol !== "file:") continue;
        url.searchParams.set("mdpx", b.images);
        img.setAttribute("src", url.href);
      } catch (e) {}
    }
    const w = document.createElement("div");
    w.className = "mdpx-block";
    w.dataset.key = b.key;
    w.append(template.content);
    return w;
  }
  // A block whose content changed is made anew. Where new blocks take the places of as many old
  // ones between the same kept blocks, each is taken for the one it replaces, and the reader's
  // state in it carries over: what was opened stays open, and what was scrolled sideways stays there.
  function counterparts(old, ordered, kept) {
    const runs = (list) => {
      const byAnchor = new Map();
      let anchor = null;
      for (const w of list) {
        if (kept.has(w)) anchor = w;
        else if (byAnchor.has(anchor)) byAnchor.get(anchor).push(w);
        else byAnchor.set(anchor, [w]);
      }
      return byAnchor;
    };
    const before = runs(old);
    const pairs = [];
    for (const [anchor, fresh] of runs(ordered)) {
      const gone = before.get(anchor);
      if (gone?.length === fresh.length) fresh.forEach((w, i) => pairs.push([gone[i], w]));
    }
    return pairs;
  }
  function markChanged(w) {
    w.classList.add("mdpx-changed");
    setTimeout(() => w.classList.remove("mdpx-changed"), config.markMs);
  }
  function alike(from, to, selector) {
    const a = from.querySelectorAll(selector);
    const b = to.querySelectorAll(selector);
    return a.length === b.length ? Array.from(a, (x, i) => [x, b[i]]) : [];
  }
  window.__mdpxDocument = {
    async sync(blocks, theme, mark) {
      await applyTheme(theme);
      const old = Array.from(article.children);
      const pool = new Map();
      for (const w of old) {
        const list = pool.get(w.dataset.key);
        if (list) list.push(w); else pool.set(w.dataset.key, [w]);
      }
      const ordered = blocks.map((b) => pool.get(b.key)?.shift() ?? createBlock(b));
      const kept = new Set(ordered.filter((w) => w.parentNode === article));
      const pairs = counterparts(old, ordered, kept);
      for (const [from, to] of pairs) for (const [a, b] of alike(from, to, "details")) b.open = a.open;
      const sideways = pairs
        .flatMap(([from, to]) => alike(from, to, "table, pre, .katex-display"))
        .filter(([a]) => a.scrollLeft > 0)
        .map(([a, b]) => [b, a.scrollLeft]);
      let changed = kept.size !== old.length || kept.size !== ordered.length;
      for (const w of old) if (!kept.has(w)) w.remove();
      let cursor = article.firstElementChild;
      for (const w of ordered) {
        if (w === cursor) cursor = cursor.nextElementSibling;
        else { article.insertBefore(w, cursor); changed = true; }
      }
      for (const [element, left] of sideways) element.scrollLeft = left;
      if (mark && old.length) for (const w of ordered) if (!kept.has(w)) markChanged(w);
      keepEnd();
      drawing = drawing.then(() => drawDiagrams(theme)).catch(() => {});
      return changed;
    },
    scroll(delta) {
      readerDown = false;
      const from = scrollY;
      const half = Math.floor(document.documentElement.clientHeight / 2);
      const top = delta.kind === "top" ? 0 : delta.kind === "bottom" ? maxTop() : scrollY + delta.dir * half;
      scrollTo({ top, behavior: "instant" });
      follow(delta.kind === "bottom" || (delta.kind === "halfpage" && delta.dir > 0 && atEnd()));
      return scrollY !== from;
    },
  };
})
`;

interface Assets {
  githubMarkdownCss: Record<Theme, string>;
  katexCss: string;
  mermaidJs: string;
}

function resolveAssets(): Assets {
  return {
    githubMarkdownCss: {
      light: require.resolve("github-markdown-css/github-markdown-light.css"),
      dark: require.resolve("github-markdown-css/github-markdown-dark.css"),
    },
    katexCss: require.resolve("katex/dist/katex.min.css"),
    mermaidJs: require.resolve("mermaid/dist/mermaid.min.js"),
  };
}

function contentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'unsafe-inline' file:",
    "img-src file: data: https: http:",
    "font-src file:",
    "connect-src 'none'",
    "base-uri file:",
  ].join("; ");
}

function shellHtml(mdDir: string, assets: Assets, nonce: string): string {
  const href = (p: string) => pathToFileURL(p).href;
  const config = {
    mermaidJs: href(assets.mermaidJs),
    nonce,
    background: PAGE_BACKGROUND,
    followingBinding: FOLLOWING_BINDING,
    markMs: MARK_MS,
  };
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(nonce)}">
<base href="${documentBaseUrl(mdDir).href}">
<link id="mdpx-light" rel="stylesheet" href="${href(assets.githubMarkdownCss.light)}">
<link id="mdpx-dark" rel="stylesheet" href="${href(assets.githubMarkdownCss.dark)}" media="not all">
<link rel="stylesheet" href="${href(assets.katexCss)}">
<style>
  html, body { margin: 0; padding: 0; }
  html { background: ${PAGE_BACKGROUND.light}; }
  /* A wheel turned past the end leaves Chrome a bounce to play, which the next click sets off. */
  html { overscroll-behavior: none; }
  .markdown-body { box-sizing: border-box; min-width: 200px; max-width: ${ARTICLE_MAX_WIDTH_CSS}px; margin: 0 auto; padding: 32px; }
  .markdown-body > .mdpx-block:first-child > :first-child { margin-top: 0 !important; }
  .markdown-body > .mdpx-block:last-child > :last-child { margin-bottom: 0 !important; }
  .markdown-body > .mdpx-block { position: relative; }
  .markdown-body > .mdpx-changed::before { content: ""; position: absolute; left: -20px; top: 0; bottom: 0; width: 4px; border-radius: 2px; background: ${MARK_COLOR}; }
  .markdown-body .katex-display { overflow-x: auto; overflow-y: hidden; padding: 6px 0; }
</style>
</head>
<body>
<article class="markdown-body"></article>
<script nonce="${nonce}">${RUNTIME}(${JSON.stringify(config)});</script>
</body>
</html>
`;
}

/** The page that shows the Markdown in `mdDir`, written to `shellPath`. */
export async function writeShell(shellPath: string, mdDir: string): Promise<void> {
  await writeFile(shellPath, shellHtml(mdDir, resolveAssets(), randomUUID()));
}

async function untilReady(page: BrowserPage): Promise<void> {
  const end = performance.now() + READY_TIMEOUT_MS;
  while (!(await page.evaluate(() => window.__mdpxDocument !== undefined).catch(() => false))) {
    if (performance.now() > end) throw new Error("the Markdown page did not start");
    await sleep(READY_POLL_MS);
  }
}

export class MarkdownPage implements ScreencastPage {
  private syncing: Promise<void> = Promise.resolve();

  private constructor(
    private readonly page: HtmlPage,
    private readonly browserPage: BrowserPage,
    private readonly mdPath: string,
    private readonly shellUrl: string,
    private theme: Theme,
  ) {}

  /** `browserPage` is a new page of a Chrome launched for HtmlPage. */
  static async open(
    browserPage: BrowserPage,
    paths: { shellPath: string; mdPath: string },
    geometry: FrameGeometry,
    theme: Theme,
    events: ScreencastEvents,
  ): Promise<MarkdownPage> {
    const shellUrl = pathToFileURL(paths.shellPath).href;
    await browserPage.exposeFunction(FOLLOWING_BINDING, (on: boolean) => events.following(on));
    const page = await HtmlPage.open(browserPage, shellUrl, geometry, theme, events);
    await untilReady(browserPage);
    const markdown = new MarkdownPage(page, browserPage, paths.mdPath, shellUrl, theme);
    await markdown.reload();
    return markdown;
  }

  resize(geometry: FrameGeometry): Promise<void> {
    return this.page.resize(geometry);
  }

  takesText(): Promise<boolean> {
    return this.page.takesText();
  }

  mouse(event: MouseEvent): Promise<void> {
    return this.page.mouse(event);
  }

  key(event: KeyEvent): Promise<void> {
    return this.page.key(event);
  }

  async scroll(delta: ScrollDelta): Promise<void> {
    const moved = await this.inShell(() => this.browserPage.evaluate((d) => window.__mdpxDocument?.scroll(d), delta));
    if (moved) this.page.expectFrame();
  }

  async setTheme(theme: Theme): Promise<void> {
    this.theme = theme;
    await this.queueSync(false);
    await this.page.setTheme(theme);
  }

  reload(): Promise<void> {
    return this.queueSync(true);
  }

  /** Renders the file again and replaces the blocks that changed, one sync at a time. A theme changes blocks the file did not, so they are not marked. */
  private queueSync(mark: boolean): Promise<void> {
    const turn = this.syncing.then(() => this.sync(mark));
    this.syncing = turn.catch(() => {});
    return turn;
  }

  /** A file that cannot be read, as while an editor replaces it, or a page moved to another document, is left as it is. */
  private async sync(mark: boolean): Promise<void> {
    const { mdPath, theme } = this;
    let blocks: readonly Block[];
    try {
      blocks = (await renderDocument(await readFile(mdPath, "utf8"), { theme, mdDir: dirname(mdPath) })).blocks;
    } catch {
      return;
    }
    const changed = await this.inShell(() => this.browserPage.evaluate((b, t, m) => window.__mdpxDocument?.sync(b, t, m), blocks, theme, mark));
    if (changed) this.page.expectFrame();
  }

  private async inShell<T>(run: () => Promise<T>): Promise<T | undefined> {
    try {
      return await run();
    } catch (e) {
      if (this.browserPage.mainFrame().url() === this.shellUrl) throw e;
      return undefined;
    }
  }
}

export async function startMarkdown(
  mdPath: string,
  session: HtmlSession & { tempDir(): Promise<string> },
): Promise<HtmlApp> {
  const shellPath = join(await session.tempDir(), "shell.html");
  await writeShell(shellPath, dirname(mdPath));
  return screencastApp(mdPath, shellPath, session, async (geometry, theme, events) =>
    MarkdownPage.open(await launchPage(session), { shellPath, mdPath }, geometry, theme, events),
  );
}
