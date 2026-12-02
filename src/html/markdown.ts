import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { dirname, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { Page as BrowserPage } from "puppeteer-core";
import { assetUrl } from "../assets.ts";
import { renderMarkdown } from "../markdown.ts";
import type { Controls, Input, Key } from "../term.ts";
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
import { startDocument, type DocumentConfig } from "./document.ts";
import type { FrameGeometry } from "./geometry.ts";
import type { KeyEvent, MouseEvent } from "./input.ts";
import { filePath, HtmlPage, type Shell, type Theme } from "./page.ts";

const READY_TIMEOUT_MS = 15000;
const READY_POLL_MS = 20;
const FOLLOWING_BINDING = "__mdpxFollowing";
const MARK_MS = 1500;
const MARK_COLOR = "#2f81f7";
const ARTICLE_MAX_WIDTH_CSS = 980;

function markdownKeys(input: Input): Key {
  if (input.type === "char" && input.char === "q") return { type: "quit" };
  return htmlKeys(input);
}

export const markdownControls: Controls = { modes: htmlControls.modes, keymap: markdownKeys };

function contentSecurityPolicy(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'unsafe-inline' file:",
    "img-src file: data: https: http:",
    "font-src file:",
    "connect-src 'none'",
    "base-uri 'none'",
  ].join("; ");
}

/** The page served in place of a Markdown file, into which what the file says is put. */
function shell(): Shell {
  const nonce = randomUUID();
  const config: DocumentConfig = {
    mermaidJs: assetUrl("mermaid.min.js"),
    nonce,
    followingBinding: FOLLOWING_BINDING,
    markMs: MARK_MS,
  };
  const html = `<!doctype html>
<html lang="en">
<head>
<link rel="stylesheet" href="${assetUrl("github-markdown.css")}">
<link rel="stylesheet" href="${assetUrl("katex.min.css")}">
<style>
  html, body { margin: 0; padding: 0; }
  @media (prefers-color-scheme: light) {
    html { background: #ffffff; }
    .shiki span { color: var(--shiki-light); }
  }
  @media (prefers-color-scheme: dark) {
    html { background: #0d1117; }
    .shiki span { color: var(--shiki-dark); }
  }
  .markdown-body { box-sizing: border-box; min-width: 200px; max-width: ${ARTICLE_MAX_WIDTH_CSS}px; margin: 0 auto; padding: 32px; }
  .markdown-body > .mdpx-changed { box-shadow: -12px 0 0 0 var(--bgColor-default), -16px 0 0 0 ${MARK_COLOR}; }
  .markdown-body .katex-display { overflow-x: auto; overflow-y: hidden; padding: 6px 0; }
</style>
</head>
<body>
<article class="markdown-body"></article>
<script nonce="${nonce}">(${startDocument})(${JSON.stringify(config)});</script>
</body>
</html>
`;
  return { html, contentSecurityPolicy: contentSecurityPolicy(nonce) };
}

function linkName(url: string, mdDir: string): string {
  const path = filePath(url);
  return path === null ? url : relative(mdDir, path) || ".";
}

async function fileVersion(url: string): Promise<string> {
  const path = filePath(url);
  if (path === null) return "";
  try {
    const { mtimeMs, size } = await stat(path);
    return `${mtimeMs}:${size}`;
  } catch {
    return "missing";
  }
}

async function untilReady(page: BrowserPage): Promise<void> {
  const end = performance.now() + READY_TIMEOUT_MS;
  while (!(await page.evaluate(() => window.__mdpxDocument !== undefined).catch(() => false))) {
    if (performance.now() > end) throw new Error("the Markdown page did not start");
    await sleep(READY_POLL_MS);
  }
}

export class MarkdownPage implements ScreencastPage {
  private readonly page: HtmlPage;
  private readonly browserPage: BrowserPage;
  private readonly mdPath: string;
  private syncing: Promise<void> = Promise.resolve();

  private constructor(page: HtmlPage, browserPage: BrowserPage, mdPath: string) {
    this.page = page;
    this.browserPage = browserPage;
    this.mdPath = mdPath;
  }

  /** `browserPage` is a new page of a Chrome launched for HtmlPage. */
  static async open(
    browserPage: BrowserPage,
    mdPath: string,
    geometry: FrameGeometry,
    theme: Theme,
    events: ScreencastEvents,
  ): Promise<MarkdownPage> {
    await browserPage.exposeFunction(FOLLOWING_BINDING, (on: boolean) => events.following(on));
    const page = await HtmlPage.open(
      browserPage,
      pathToFileURL(mdPath).href,
      geometry,
      theme,
      { ...events, blocked: (url) => events.blocked(linkName(url, dirname(mdPath))) },
      { shows: (url) => filePath(url) === mdPath, shell: shell() },
    );
    await untilReady(browserPage);
    const markdown = new MarkdownPage(page, browserPage, mdPath);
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

  setTheme(theme: Theme): Promise<void> {
    return this.page.setTheme(theme);
  }

  /** Renders the file again and replaces the blocks that changed, one sync at a time. */
  reload(): Promise<void> {
    const turn = this.syncing.then(() => this.sync());
    this.syncing = turn.catch(() => {});
    return turn;
  }

  /** A file that cannot be read, as while an editor replaces it, leaves the page as it is. */
  private async sync(): Promise<void> {
    let html: string;
    try {
      html = await renderMarkdown(await readFile(this.mdPath, "utf8"));
    } catch {
      return;
    }
    const images = await this.browserPage.evaluate((h) => window.__mdpxDocument!.prepare(h), html);
    const versions = await Promise.all(images.map(fileVersion));
    const changed = await this.browserPage.evaluate((v) => window.__mdpxDocument!.show(v), versions);
    if (changed) this.page.expectFrame();
  }
}

export function startMarkdown(mdPath: string, session: HtmlSession): HtmlApp {
  return screencastApp(mdPath, session, async (geometry, theme, events) =>
    MarkdownPage.open(await launchPage(session, geometry.scale), mdPath, geometry, theme, events),
  );
}
