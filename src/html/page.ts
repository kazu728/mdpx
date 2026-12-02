import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { CDPSession, Dialog, Frame, Page as BrowserPage, Protocol } from "puppeteer-core";
import type { LaunchOptions } from "../chrome.ts";
import { pngFits, type FrameGeometry } from "./geometry.ts";
import { retryThroughHandover } from "./handover.ts";
import type { KeyEvent, MouseEvent } from "./input.ts";
import { Screencast } from "./screencast.ts";
import { stepSelectByArrows } from "./select.ts";

const WORLD = "mdpx";
const RESTORE_QUIET_MS = 3000;
const FOCUS_ANSWER_MS = 200;

export type Theme = "light" | "dark";

export type DialogType = Protocol.Page.DialogType;

const ACCEPTED_DIALOGS: ReadonlySet<DialogType> = new Set(["alert", "beforeunload"]);

export function launchOptions(scale: number): LaunchOptions {
  return {
    // Emulating the scale instead would make the screencast send frames at 1x.
    args: [`--force-device-scale-factor=${scale}`],
    ignoreDefaultArgs: ["--hide-scrollbars"],
  };
}

export interface PageEvents {
  /** Chrome holds back the next frame until the returned promise settles. */
  frame(pngBase64: string): Promise<void>;
  blocked(url: string): void;
  navigated(url: string): void;
  dialog(type: DialogType, message: string): void;
}

const isFile = (url: string) => url.startsWith("file:");

export function filePath(url: string): string | null {
  try {
    return fileURLToPath(url);
  } catch {
    return null;
  }
}

export interface Shell {
  html: string;
  contentSecurityPolicy: string;
}

export interface Content {
  /** Whether the page may show a URL. */
  shows(url: string): boolean;
  /** Served once in place of the file the page opens, which then stays the only one. */
  shell?: Shell;
}

function fulfillment({ html, contentSecurityPolicy }: Shell): Omit<Protocol.Fetch.FulfillRequestRequest, "requestId"> {
  return {
    responseCode: 200,
    responseHeaders: [
      { name: "Content-Type", value: "text/html; charset=utf-8" },
      { name: "Content-Security-Policy", value: contentSecurityPolicy },
    ],
    body: Buffer.from(html).toString("base64"),
  };
}

/**
 * Keeps the page on the URLs it may show. Navigations of the main frame elsewhere are aborted, which
 * leaves the page as it was. A new window is closed at once; one for a URL the page may show opens in
 * this page instead. Frames inside the page load what they like.
 */
async function guardNavigation(
  page: BrowserPage,
  session: CDPSession,
  { shows, shell }: Content,
  blocked: (url: string) => void,
  closed: () => void,
): Promise<void> {
  const browser = await page.browser().target().createCDPSession();
  const { targetInfo } = await session.send("Target.getTargetInfo");
  const { frameTree } = await session.send("Page.getFrameTree");
  const mainFrameId = frameTree.frame.id;
  const popups = new Set<string>();
  let served = false;

  browser.on("Fetch.requestPaused", ({ requestId, frameId, request }) => {
    const main = frameId === mainFrameId;
    const allowed = main ? shows(request.url) && !served : !popups.has(frameId);
    const reply = () => {
      if (!allowed) return browser.send("Fetch.failRequest", { requestId, errorReason: "Aborted" });
      if (!main || !shell) return browser.send("Fetch.continueRequest", { requestId });
      served = true;
      return browser.send("Fetch.fulfillRequest", { requestId, ...fulfillment(shell) });
    };
    if (main && !allowed) blocked(request.url);
    reply().catch(() => {});
  });

  browser.on("Target.targetCreated", ({ targetInfo: opened }) => {
    if (opened.openerId !== targetInfo.targetId) return;
    popups.add(opened.targetId);
    closePopup(browser, opened.targetId).catch(() => {}).then(closed);
  });

  session.on("Page.windowOpen", ({ url }) => {
    if (shows(url)) session.send("Page.navigate", { url }).catch(() => {});
    else blocked(url);
  });

  await browser.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document" }] });
  await browser.send("Target.setDiscoverTargets", { discover: true });
}

async function closePopup(browser: CDPSession, targetId: string): Promise<void> {
  // Puppeteer holds every new page until it has set it up. Closing a popup it still holds leaves
  // the page that opened it frozen, so release it first.
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  await browser.connection()?.session(sessionId)?.send("Runtime.runIfWaitingForDebugger");
  await browser.send("Target.closeTarget", { targetId });
}

function focusTakesText(): boolean {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  return element?.matches(":read-write") ?? false;
}

/**
 * A frame the focus has left points at its body again, so only the frame holding the focus can say
 * yes. A frame yet to load a document never answers and holds no field; the page is this slow only
 * while busy, and then the key is left to it.
 */
function frameTakesText(frame: Frame, main: boolean): Promise<boolean> {
  const answer = frame.evaluate(focusTakesText).catch(() => main);
  return Promise.race([answer, sleep(FOCUS_ANSWER_MS, main)]);
}

/**
 * A wheel turned past the end leaves Chrome a bounce to play, which moves the page at the next click
 * once a script has scrolled it elsewhere. In a frame this would also keep the wheel from the page around it.
 */
function stopBounce(): void {
  if (window !== window.top) return;
  const style = new CSSStyleSheet();
  style.replaceSync(":where(:root) { overscroll-behavior: none }");
  document.adoptedStyleSheets.push(style);
}

function closeDialog(dialog: Dialog, events: PageEvents): void {
  const reply = ACCEPTED_DIALOGS.has(dialog.type()) ? dialog.accept() : dialog.dismiss();
  reply.catch(() => {});
  events.dialog(dialog.type(), dialog.message());
}

function restoreScroll(path: string, x: number, y: number, quietMs: number): void {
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

export class HtmlPage {
  private readonly page: BrowserPage;
  private readonly session: CDPSession;
  private geometry: FrameGeometry;
  private document = "";
  private kept: { path: string; script: Promise<string | null> } | null = null;
  private readonly screencast: Screencast;

  private constructor(
    page: BrowserPage,
    session: CDPSession,
    geometry: FrameGeometry,
    frame: (pngBase64: string) => Promise<void>,
  ) {
    this.page = page;
    this.session = session;
    this.geometry = geometry;
    this.screencast = new Screencast(session, {
      frame,
      fits: (png) => pngFits(png, this.geometry),
      stalled: () => void this.refresh().catch(() => {}),
    });
  }

  static async open(
    page: BrowserPage,
    url: string,
    geometry: FrameGeometry,
    theme: Theme,
    events: PageEvents,
    content: Content = { shows: isFile },
  ): Promise<HtmlPage> {
    const session = await page.createCDPSession();
    const html = new HtmlPage(page, session, geometry, (png) => events.frame(png));
    session.on("Page.frameNavigated", ({ frame }) => {
      if (frame.parentId) return;
      html.document = frame.unreachableUrl ?? frame.url;
      events.navigated(html.document);
    });
    page.on("dialog", (dialog) => closeDialog(dialog, events));
    await session.send("Page.enable");
    // Once a new window has been opened, Chrome sends frames of the headless window's own size
    // instead of the viewport's, until the viewport is set again.
    await guardNavigation(page, session, content, (url) => events.blocked(url), () => void html.refresh().catch(() => {}));
    await session.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${stepSelectByArrows})()`, worldName: WORLD });
    await session.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${stopBounce})()`, worldName: WORLD });
    await html.setViewport();
    await html.emulateTheme(theme);
    const { errorText } = await session.send("Page.navigate", { url });
    if (errorText) throw new Error(errorText);
    await html.screencast.start();
    return html;
  }

  async resize(geometry: FrameGeometry): Promise<void> {
    this.geometry = geometry;
    await this.refresh();
  }

  async setTheme(theme: Theme): Promise<void> {
    await this.emulateTheme(theme);
    this.screencast.expectFrame();
  }

  async takesText(): Promise<boolean> {
    const main = this.page.mainFrame();
    const answers = await Promise.all(this.page.frames().map((frame) => frameTakesText(frame, frame === main)));
    return answers.includes(true);
  }

  async mouse(event: MouseEvent): Promise<void> {
    if (event.type === "mousePressed" || event.type === "mouseWheel") this.forgetScroll();
    await this.session.send("Input.dispatchMouseEvent", event).catch(() => {});
    if (event.type !== "mouseMoved") this.screencast.expectFrame();
  }

  async key(event: KeyEvent): Promise<void> {
    if (event.type !== "keyUp") this.forgetScroll();
    await this.session.send("Input.dispatchKeyEvent", event).catch(() => {});
    this.screencast.expectFrame();
  }

  expectFrame(): void {
    this.screencast.expectFrame();
  }

  /** The position is read once and kept until the reader moves the page: a page still coming back would read short of it. */
  async reload(): Promise<void> {
    const path = new URL(this.document).pathname;
    let kept = this.kept;
    if (kept?.path !== path) {
      this.forgetScroll();
      kept = this.kept = { path, script: retryThroughHandover(this.session, () => this.keepScroll(path)) };
    }
    await kept.script;
    await retryThroughHandover(this.session, () => this.session.send("Page.reload"));
    this.screencast.expectFrame();
  }

  /** The screencast is restarted because it does not reliably send a frame for a new viewport. */
  private refresh(): Promise<void> {
    return this.screencast.restart(() => this.setViewport());
  }

  private async setViewport(): Promise<void> {
    const { widthCss, heightCss } = this.geometry;
    // 0 keeps the scale Chrome was launched with.
    await this.page.setViewport({ width: widthCss, height: heightCss, deviceScaleFactor: 0 });
  }

  private async emulateTheme(theme: Theme): Promise<void> {
    await this.page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: theme }]);
  }

  private async keepScroll(path: string): Promise<string> {
    const { cssLayoutViewport } = await this.session.send("Page.getLayoutMetrics");
    const args = [path, cssLayoutViewport.pageX, cssLayoutViewport.pageY, RESTORE_QUIET_MS].map((a) => JSON.stringify(a));
    const source = `(${restoreScroll})(${args.join()})`;
    const { identifier } = await this.session.send("Page.addScriptToEvaluateOnNewDocument", { source, worldName: WORLD });
    return identifier;
  }

  private forgetScroll(): void {
    const script = this.kept?.script;
    this.kept = null;
    void script?.then((identifier) => {
      if (identifier !== null) this.session.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }).catch(() => {});
    });
  }
}
