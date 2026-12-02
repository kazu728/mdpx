import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Page as BrowserPage } from "puppeteer-core";
import { Chrome, resolveExecutable } from "../src/chrome.ts";
import type { ScreencastEvents } from "../src/html/app.ts";
import { resolveFrameGeometry } from "../src/html/geometry.ts";
import { MarkdownPage, writeShell } from "../src/html/markdown.ts";
import { launchOptions } from "../src/html/page.ts";

const exe = await resolveExecutable();

const fixture = (name: string) => resolve(import.meta.dir, "fixtures", name);

const SCALE = 2;
const CELL = { cellWpx: 14, cellHpx: 31 };
const PANE = resolveFrameGeometry({ cols: 104, rows: 33 }, CELL, SCALE, null);

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const end = performance.now() + timeoutMs;
  while (!(await check())) {
    if (performance.now() > end) throw new Error(`timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const paragraphs = (from: number, to: number, word = "Paragraph") =>
  Array.from({ length: to - from }, (_, i) => `${word} ${from + i}`).join("\n\n");

const DETAILS = "<details>\n<summary>More</summary>\n\nHidden\n\n</details>";

const svg = (width: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="20"><rect width="${width}" height="20" fill="red"/></svg>`;

function luminance(color: string): number {
  const [r, g, b] = color.match(/[\d.]+/g)!.map(Number);
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

// One Chrome for the whole file: under Bun, launching Chrome over a pipe now and then hangs.
describe.skipIf(!exe)("markdown page", () => {
  const frames: string[] = [];
  const follows: boolean[] = [];
  const blocked: string[] = [];
  const events: ScreencastEvents = {
    frame: async (png) => void frames.push(png),
    blocked: (target) => void blocked.push(target),
    navigated: () => {},
    dialog: () => {},
    following: (on) => void follows.push(on),
  };
  let dir: string;
  let docs: string;
  let mdPath: string;
  let shellUrl: string;
  let chrome: Chrome;
  let browserPage: BrowserPage;
  let page: MarkdownPage;

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "mdpx-markdown-")));
    docs = join(dir, "docs");
    const work = join(dir, "work");
    mkdirSync(docs);
    mkdirSync(work);
    mdPath = join(docs, "doc.md");
    writeFileSync(mdPath, "# start\n");
    const shellPath = join(work, "shell.html");
    shellUrl = pathToFileURL(shellPath).href;
    await writeShell(shellPath, docs);
    chrome = new Chrome(exe!);
    browserPage = await chrome.launch(launchOptions(SCALE));
    page = await MarkdownPage.open(browserPage, { shellPath, mdPath }, PANE, "light", events);
  }, 30000);

  afterAll(async () => {
    await chrome?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const text = () => browserPage.evaluate(() => document.querySelector("article")!.textContent!);
  const scrolled = () => browserPage.evaluate(() => scrollY);
  const detailsOpen = () => browserPage.evaluate(() => document.querySelector("details")!.open);
  const painted = () => browserPage.evaluate(() => new Promise((r) => requestAnimationFrame(r)));

  async function show(markdown: string): Promise<void> {
    writeFileSync(mdPath, markdown);
    await page.setTheme("light");
    await page.scroll({ kind: "top" });
    follows.length = 0;
  }

  async function save(markdown: string): Promise<void> {
    writeFileSync(mdPath, markdown);
    await page.reload();
  }

  async function openDetails(): Promise<void> {
    await browserPage.click("summary");
    await until(detailsOpen);
    await browserPage.evaluate(() => void ((document.querySelector("details") as unknown as { kept: boolean }).kept = true));
  }

  const sameDetails = () =>
    browserPage.evaluate(() => (document.querySelector("details") as unknown as { kept?: boolean }).kept === true);

  const marked = () =>
    browserPage.evaluate(() =>
      Array.from(document.querySelectorAll(".mdpx-block"), (w) => getComputedStyle(w, "::before").backgroundColor !== "rgba(0, 0, 0, 0)"),
    );

  test("wrapping each block leaves GitHub's layout exactly as it was, and a block marked as changed keeps it", async () => {
    copyFileSync(fixture("red.png"), join(docs, "red.png"));
    const sample = readFileSync(fixture("sample.md"), "utf8");
    const layout = () =>
      browserPage.evaluate(() => {
        const wrapped = document.querySelector("article.markdown-body")!;
        const plain = wrapped.cloneNode(true) as HTMLElement;
        for (const w of Array.from(plain.querySelectorAll(":scope > .mdpx-block"))) w.replaceWith(...Array.from(w.childNodes));
        Object.assign(plain.style, { position: "absolute", top: "0", left: "0", right: "0" });
        document.body.appendChild(plain);
        const firsts = Array.from(wrapped.children, (w) => w.firstElementChild!);
        const top = (e: Element, root: Element) => e.getBoundingClientRect().top - root.getBoundingClientRect().top;
        const drifts = firsts.map((e, i) => Math.abs(top(e, wrapped) - top(plain.children[i]!, plain)));
        const heights = Math.abs(wrapped.getBoundingClientRect().height - plain.getBoundingClientRect().height);
        plain.remove();
        return { blocks: firsts.length, drift: Math.max(heights, ...drifts) };
      });
    await show(sample);
    await until(() => browserPage.evaluate(() => document.querySelector(".mermaid svg") !== null && document.querySelector("img")!.complete), 15000);
    const shown = await layout();
    expect(shown.blocks).toBeGreaterThan(10);
    expect(shown.drift).toBe(0);
    await save(sample.replace("Paragraph text", "Edited text"));
    expect(await marked()).toContain(true);
    expect((await layout()).drift).toBe(0);
  }, 30000);

  test("math, alerts and the article's width are styled as on GitHub", async () => {
    await show("$E = mc^2$\n\n> [!NOTE]\n> body\n");
    const style = await browserPage.evaluate(() => ({
      math: getComputedStyle(document.querySelector(".katex-html > *")!).position,
      alert: getComputedStyle(document.querySelector(".markdown-alert")!).borderLeftStyle,
    }));
    expect(style).toEqual({ math: "relative", alert: "solid" });

    await page.resize(resolveFrameGeometry({ cols: 300, rows: 33 }, CELL, SCALE, null));
    const box = await browserPage.evaluate(() => {
      const r = document.querySelector("article")!.getBoundingClientRect();
      return { width: r.width, left: r.left, right: document.documentElement.clientWidth - r.right };
    });
    expect(box.width).toBe(980);
    expect(box.left).toBeGreaterThan(0);
    expect(Math.abs(box.left - box.right)).toBeLessThanOrEqual(1);
    await page.resize(PANE);
  }, 30000);

  test("moving a diagram to another place in the file keeps the one already drawn", async () => {
    const diagram = "```mermaid\ngraph TD; A-->B\n```";
    await show(`intro\n\n${diagram}\n\noutro`);
    await until(() => browserPage.evaluate(() => document.querySelector(".mermaid svg") !== null), 15000);
    await browserPage.evaluate(() => void ((document.querySelector(".mermaid svg") as unknown as { kept: boolean }).kept = true));
    await save(`${diagram}\n\nintro\n\noutro`);
    expect(await browserPage.evaluate(() => document.querySelector("article")!.firstElementChild!.querySelector(".mermaid") !== null)).toBe(true);
    expect(await browserPage.evaluate(() => (document.querySelector(".mermaid svg") as unknown as { kept?: boolean })?.kept)).toBe(true);
  }, 30000);

  test("a save replaces only the blocks that changed, so a details the reader opened stays open, and the change is painted", async () => {
    await show(`${DETAILS}\n\nBefore`);
    await openDetails();
    frames.length = 0;
    await save(`${DETAILS}\n\nAfter`);
    expect(await text()).toContain("After");
    expect(await detailsOpen()).toBe(true);
    expect(await sameDetails()).toBe(true);
    await until(() => frames.length > 0);
  }, 30000);

  test("text added above the view keeps what the reader is looking at in place", async () => {
    const body = paragraphs(0, 120);
    await show(body);
    const top = (t: string) =>
      browserPage.evaluate((t) => Array.from(document.querySelectorAll("p")).find((p) => p.textContent === t)!.getBoundingClientRect().top, t);
    await browserPage.evaluate(() => Array.from(document.querySelectorAll("p")).find((p) => p.textContent === "Paragraph 60")!.scrollIntoView());
    await painted();
    const before = await top("Paragraph 60");
    const scrolledBefore = await scrolled();
    await save(`${paragraphs(0, 20, "Added")}\n\n${body}`);
    await painted();
    expect(Math.abs((await top("Paragraph 60")) - before)).toBeLessThan(1);
    expect(await scrolled()).toBeGreaterThan(scrolledBefore);
  }, 30000);

  test("a save marks the blocks it changed for a moment, in the margin left of them", async () => {
    await show("first\n\nsecond\n\nthird");
    expect(await marked()).toEqual([false, false, false]);
    await save("first\n\nsecond, edited\n\nthird\n\nadded");
    expect(await marked()).toEqual([false, true, false, true]);
    const bar = await browserPage.evaluate(() => {
      const [article, block] = [document.querySelector("article")!, document.querySelectorAll(".mdpx-block")[1]!];
      const style = getComputedStyle(block, "::before");
      return {
        left: block.getBoundingClientRect().left + parseFloat(style.left) - article.getBoundingClientRect().left,
        height: parseFloat(style.height),
        blockHeight: block.getBoundingClientRect().height,
      };
    });
    expect(bar.left).toBeGreaterThanOrEqual(0);
    expect(bar.left).toBeLessThan(32);
    expect(bar.height).toBe(bar.blockHeight);
    await until(async () => (await marked()).every((m) => !m), 3000);
  }, 30000);

  test("t and the first showing of the file mark nothing", async () => {
    await show("text\n\n```ts\nconst x = 1;\n```");
    expect(await marked()).toEqual([false, false]);
    await page.setTheme("dark");
    expect(await marked()).toEqual([false, false]);
  }, 30000);

  const atEnd = () =>
    browserPage.evaluate(() => scrollY >= document.scrollingElement!.scrollHeight - document.documentElement.clientHeight - 1);
  const followed = (on: boolean) => until(() => follows.at(-1) === on);
  async function settles(act: () => Promise<void>): Promise<void> {
    type Ended = { ended: Promise<void> };
    await browserPage.evaluate(() => {
      const from = scrollY;
      (window as unknown as Ended).ended = new Promise((r) => {
        const ended = () => {
          if (scrollY === from) return;
          removeEventListener("scrollend", ended);
          r();
        };
        addEventListener("scrollend", ended);
      });
    });
    await act();
    await browserPage.evaluate(() => (window as unknown as Ended).ended);
  }

  test("Ctrl-D and Ctrl-U move by half the view, G goes to the end, and g back to the top", async () => {
    await show(paragraphs(0, 120));
    const half = await browserPage.evaluate(() => Math.floor(document.documentElement.clientHeight / 2));
    await page.scroll({ kind: "halfpage", dir: 1 });
    await page.scroll({ kind: "halfpage", dir: 1 });
    expect(Math.abs((await scrolled()) - 2 * half)).toBeLessThan(1);
    await page.scroll({ kind: "halfpage", dir: -1 });
    expect(Math.abs((await scrolled()) - half)).toBeLessThan(1);
    await page.scroll({ kind: "bottom" });
    expect(await atEnd()).toBe(true);
    await followed(true);
    await page.scroll({ kind: "top" });
    expect(await scrolled()).toBe(0);
    await followed(false);
  }, 30000);

  test("after G the end stays in view as saves add to the file, and as an image and a diagram grow it after the save", async () => {
    await show(paragraphs(0, 120));
    await page.scroll({ kind: "bottom" });
    await followed(true);
    await save(paragraphs(0, 160));
    expect(await atEnd()).toBe(true);
    writeFileSync(join(docs, "tall.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="900"/>');
    await save(`${paragraphs(0, 160)}\n\n![tall](tall.svg)\n\n\`\`\`mermaid\ngraph TD\n  A --> B\n  B --> C\n  C --> D\n\`\`\``);
    await until(() =>
      browserPage.evaluate(() => document.querySelector("img")!.naturalHeight === 900 && document.querySelector("pre.mermaid svg") !== null),
    15000);
    await painted();
    expect(await atEnd()).toBe(true);
  }, 30000);

  test("the wheel up, a key that scrolls up and a click stop following; a scroll down that reaches the end starts it", async () => {
    await show(paragraphs(0, 120));
    await page.scroll({ kind: "bottom" });
    await followed(true);
    await page.mouse({ type: "mouseWheel", x: 100, y: 100, deltaX: 0, deltaY: -200 });
    await followed(false);
    await save(paragraphs(0, 160));
    expect(await atEnd()).toBe(false);

    while (!(await atEnd())) await page.scroll({ kind: "halfpage", dir: 1 });
    await followed(true);
    await settles(async () => {
      await page.key({ type: "rawKeyDown", key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 });
      await page.key({ type: "keyUp", key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 });
    });
    await followed(false);

    await page.mouse({ type: "mouseWheel", x: 100, y: 100, deltaX: 0, deltaY: 100000 });
    await followed(true);
    await page.mouse({ type: "mousePressed", x: 100, y: 100, button: "left", buttons: 1, clickCount: 1 });
    await page.mouse({ type: "mouseReleased", x: 100, y: 100, button: "left", buttons: 0, clickCount: 1 });
    await followed(false);
  }, 30000);

  test("a wheel turned past the end leaves nothing that moves the page after g and a click", async () => {
    await show(paragraphs(0, 120));
    await settles(() => page.mouse({ type: "mouseWheel", x: 100, y: 100, deltaX: 0, deltaY: 100000 }));
    expect(await atEnd()).toBe(true);
    await save(paragraphs(0, 121));
    await page.scroll({ kind: "top" });
    await page.mouse({ type: "mouseMoved", x: 200, y: 50, button: "none", buttons: 0 });
    await page.mouse({ type: "mousePressed", x: 200, y: 50, button: "left", buttons: 1, clickCount: 1 });
    await page.mouse({ type: "mouseReleased", x: 200, y: 50, button: "left", buttons: 0, clickCount: 1 });
    await new Promise((r) => setTimeout(r, 400));
    expect(await scrolled()).toBe(0);
  }, 30000);

  test("t switches the page, the code and the diagrams to the other theme, and a details the reader opened stays open", async () => {
    await show(`${DETAILS}\n\n\`\`\`ts\nconst x = 1;\n\`\`\`\n\n\`\`\`mermaid\ngraph LR\n  A --> B\n\`\`\``);
    await openDetails();
    const codeColor = () => browserPage.evaluate(() => getComputedStyle(document.querySelector("pre.shiki span span")!).color);
    const nodeFill = () =>
      browserPage.evaluate(() => {
        const shape = document.querySelector("pre.mermaid svg .node :is(rect, polygon, path)");
        return shape ? getComputedStyle(shape).fill : null;
      });
    await until(async () => (await nodeFill()) !== null, 15000);
    const lightFill = (await nodeFill())!;
    const lightCode = await codeColor();
    expect(luminance(lightFill)).toBeGreaterThan(128);

    await page.setTheme("dark");
    expect(await browserPage.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)).toBe("rgb(13, 17, 23)");
    expect(await codeColor()).not.toBe(lightCode);
    expect(await detailsOpen()).toBe(true);
    expect(await sameDetails()).toBe(true);
    await until(async () => {
      const fill = await nodeFill();
      return fill !== null && luminance(fill) < 128;
    }, 15000);
  }, 60000);

  test("both styles stay loaded, so t switches between them with no frame painted between the two", async () => {
    await show("| a |\n| --- |\n| b |");
    const bothLoaded = () =>
      browserPage.evaluate(() => Array.from(document.querySelectorAll<HTMLLinkElement>("link[id^=mdpx-]"), (l) => l.sheet !== null));
    expect(await bothLoaded()).toEqual([true, true]);
    type Watch = { unstyled: number; watching: boolean };
    await browserPage.evaluate(() => {
      const w = window as unknown as Watch;
      w.unstyled = 0;
      w.watching = true;
      const check = () => {
        if (!w.watching) return;
        if (getComputedStyle(document.querySelector("table")!).display !== "block") w.unstyled++;
        requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    });
    for (const theme of ["dark", "light", "dark", "light"] as const) {
      await page.setTheme(theme);
      expect(await bothLoaded()).toEqual([true, true]);
    }
    await painted();
    const unstyled = await browserPage.evaluate(() => {
      const w = window as unknown as Watch;
      w.watching = false;
      return w.unstyled;
    });
    expect(unstyled).toBe(0);
  }, 30000);

  test("a details the reader opened stays open when its own text is edited, and when t changes the code inside it", async () => {
    const details = (text: string) => `<details>\n<summary>More</summary>\n\n${text}\n\n\`\`\`ts\nconst x = 1;\n\`\`\`\n\n</details>`;
    await show(`${details("first")}\n\nAfter`);
    await openDetails();
    await save(`${details("second")}\n\nAfter`);
    expect(await text()).toContain("second");
    expect(await detailsOpen()).toBe(true);
    await page.setTheme("dark");
    expect(await detailsOpen()).toBe(true);
  }, 30000);

  test("a wide table scrolled sideways stays where it was when one of its cells is edited", async () => {
    const table = (cell: string) => {
      const row = (c: (i: number) => string) => `| ${Array.from({ length: 30 }, (_, i) => c(i)).join(" | ")} |`;
      return [row((i) => `column${i}`), row(() => "---"), row((i) => (i === 0 ? cell : `value${i}`))].join("\n");
    };
    const scrolledLeft = () => browserPage.evaluate(() => document.querySelector("table")!.scrollLeft);
    await show(table("first"));
    await browserPage.evaluate(() => void (document.querySelector("table")!.scrollLeft = 300));
    expect(await scrolledLeft()).toBe(300);
    await save(table("second"));
    expect(await text()).toContain("second");
    expect(await scrolledLeft()).toBe(300);
  }, 30000);

  test("a wide formula scrolls sideways on its own, as on GitHub, and a tall one gets no scrollbar of its own", async () => {
    const wide = Array.from({ length: 40 }, (_, i) => `a_{${i}} b_{${i}}`).join(" + ");
    await show(`$$\n${wide}\n$$\n\n\`\`\`math\n${wide}\n\`\`\`\n\n$$\n\\frac{\\int_0^\\infty \\sum_{k=1}^{n} x_k \\, dx}{\\prod_{j=1}^{m} \\sqrt{y_j}}\n$$`);
    const sizes = await browserPage.evaluate(() => ({
      page: [document.documentElement.scrollWidth, document.documentElement.clientWidth],
      formulas: Array.from(document.querySelectorAll(".katex-display"), (e) => ({
        wide: e.scrollWidth > e.clientWidth,
        overflowY: getComputedStyle(e).overflowY,
      })),
    }));
    expect(sizes.page[0]).toBe(sizes.page[1]!);
    expect(sizes.formulas.map((f) => f.wide)).toEqual([true, true, false]);
    expect(sizes.formulas.every((f) => f.overflowY === "hidden")).toBe(true);
  }, 30000);

  test("a wide formula scrolled sideways stays where it was when it is edited", async () => {
    const formula = (last: string) => `$$\n${Array.from({ length: 40 }, (_, i) => `a_{${i}}`).join(" + ")} + ${last}\n$$`;
    const scrolledLeft = () => browserPage.evaluate(() => document.querySelector(".katex-display")!.scrollLeft);
    await show(formula("x"));
    await browserPage.evaluate(() => void (document.querySelector(".katex-display")!.scrollLeft = 200));
    expect(await scrolledLeft()).toBe(200);
    await save(formula("y"));
    expect(await scrolledLeft()).toBe(200);
  }, 30000);

  test("an image replaced on disk is shown anew by the next save, and an edit beside an unchanged one keeps its URL", async () => {
    const image = join(docs, "pic.svg");
    const width = () => browserPage.evaluate(() => document.querySelector("img")?.naturalWidth ?? 0);
    const src = () => browserPage.evaluate(() => document.querySelector("img")!.src);
    writeFileSync(image, svg(40));
    await show("![pic](pic.svg) first");
    await until(async () => (await width()) === 40);
    const first = await src();
    await save("![pic](pic.svg) second");
    expect(await text()).toContain("second");
    expect(await src()).toBe(first);
    writeFileSync(image, svg(80));
    await save("![pic](pic.svg) third");
    await until(async () => (await width()) === 80);
  }, 30000);

  test("a link to a fragment scrolls to its target or stays put, and the page keeps showing the file", async () => {
    await show(`[to target](#target) [missing](#missing) [top](#)\n\n${paragraphs(0, 80)}\n\n<a id="target"></a>Target`);
    await browserPage.click('a[href="#target"]');
    await until(async () => (await scrolled()) > 0);
    expect(browserPage.url()).toBe(shellUrl);

    await browserPage.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
    await browserPage.click('a[href="#missing"]');
    await new Promise((r) => setTimeout(r, 200));
    expect(await scrolled()).toBe(0);

    await browserPage.evaluate(() => scrollTo({ top: 10, behavior: "instant" }));
    await browserPage.click('a[href="#"]');
    await until(async () => (await scrolled()) === 0);
    expect(browserPage.url()).toBe(shellUrl);

    await save("after the links");
    expect(await text()).toContain("after the links");
  }, 30000);

  test("a link to another file or a site leaves the page showing the file, and names where it leads", async () => {
    mkdirSync(join(docs, "sub"), { recursive: true });
    writeFileSync(join(docs, "sub", "メモ 1.md"), "# other");
    const links: [link: string, named: string][] = [
      ['<a href="sub/メモ 1.md">same window</a>', "sub/メモ 1.md"],
      ['<a href="sub/メモ 1.md#part" target="_blank">new window</a>', "sub/メモ 1.md"],
      ['<a href="missing.txt">missing</a>', "missing.txt"],
      ['<a href="../above.md">above</a>', "../above.md"],
      ['<a href="./">directory</a>', "."],
      ['<a href="https://example.com/a%20b">site</a>', "https://example.com/a%20b"],
    ];
    await show(links.map(([link]) => link).join("\n\n"));
    for (const [i, [, named]] of links.entries()) {
      blocked.length = 0;
      await (await browserPage.$$("article a"))[i]!.click();
      await until(() => blocked.length > 0);
      expect(blocked).toEqual([named]);
      expect(browserPage.url()).toBe(shellUrl);
    }
    await save("saved after the links");
    expect(await text()).toContain("saved after the links");
  }, 30000);

  test("a file that cannot be read leaves the page as it was", async () => {
    await show("kept");
    unlinkSync(mdPath);
    await page.reload();
    expect(await text()).toContain("kept");
    await save("back");
    expect(await text()).toContain("back");
  }, 30000);
});
