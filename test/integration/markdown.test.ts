import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import type { Page as BrowserPage } from "puppeteer-core";
import { Chrome, resolveExecutable } from "../../src/chrome.ts";
import { resolveFrameGeometry } from "../../src/geometry.ts";
import { keyEvents } from "../../src/input.ts";
import { markdownShell } from "../../src/markdown/page.ts";
import { Page, type PageEvents } from "../../src/page.ts";

const exe = await resolveExecutable();

const fixture = (name: string) => resolve(import.meta.dirname, "fixtures", name);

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

describe("markdown page", { skip: !exe && "no Chrome" }, () => {
  const frames: string[] = [];
  const follows: boolean[] = [];
  const blocked: string[] = [];
  const events: PageEvents = {
    frame: async (png) => void frames.push(png),
    blocked: (target) => void blocked.push(target),
    navigated: () => {},
    dialog: () => {},
    following: (on) => void follows.push(on),
  };
  let dir: string;
  let docs: string;
  let mdPath: string;
  let mdUrl: string;
  let chrome: Chrome;
  let browserPage: BrowserPage;
  let page: Page;

  before(async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "pagecat-markdown-")));
    docs = join(dir, "docs");
    mkdirSync(docs);
    mdPath = join(docs, "doc.md");
    writeFileSync(mdPath, "# start\n");
    mdUrl = pathToFileURL(mdPath).href;
    chrome = new Chrome(exe!);
    browserPage = await chrome.launch(SCALE);
    page = await Page.open(browserPage, mdPath, markdownShell(mdPath), PANE, events);
  });

  after(async () => {
    await chrome?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const shownUrl = () => browserPage.url().replace(/#.*/, "");
  const text = () => browserPage.evaluate(() => document.querySelector("article")!.textContent!);
  const scrolled = () => browserPage.evaluate(() => scrollY);
  const detailsOpen = () => browserPage.evaluate(() => document.querySelector("details")!.open);
  const painted = () => browserPage.evaluate(() => new Promise((r) => requestAnimationFrame(r)));

  async function show(markdown: string): Promise<void> {
    await page.setTheme("light");
    await save("");
    await save(markdown);
    await press("g");
    follows.length = 0;
  }

  async function save(markdown: string): Promise<void> {
    writeFileSync(mdPath, markdown);
    await page.reload();
  }

  async function press(char: string): Promise<void> {
    for (const event of keyEvents({ type: "char", char })) await page.key(event);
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
      Array.from(document.querySelector("article")!.children, (block) => getComputedStyle(block).boxShadow !== "none"),
    );

  test("math, alerts and the article's width are styled as on GitHub", async () => {
    await show("$E = mc^2$\n\n> [!NOTE]\n> body\n");
    const style = await browserPage.evaluate(() => ({
      math: getComputedStyle(document.querySelector(".katex-html > *")!).position,
      alert: getComputedStyle(document.querySelector(".markdown-alert")!).borderLeftStyle,
    }));
    assert.deepEqual(style, { math: "relative", alert: "solid" });

    await page.resize(resolveFrameGeometry({ cols: 300, rows: 33 }, CELL, SCALE, null));
    const box = await browserPage.evaluate(() => {
      const r = document.querySelector("article")!.getBoundingClientRect();
      return { width: r.width, left: r.left, right: document.documentElement.clientWidth - r.right };
    });
    assert.equal(box.width, 980);
    assert.ok(box.left > 0);
    assert.ok(Math.abs(box.left - box.right) <= 1);
    await page.resize(PANE);
  });

  test("moving a diagram to another place in the file keeps the one already drawn", async () => {
    const diagram = "```mermaid\ngraph TD; A-->B\n```";
    await show(`intro\n\n${diagram}\n\noutro`);
    await until(() => browserPage.evaluate(() => document.querySelector(".mermaid > svg") !== null), 15000);
    await browserPage.evaluate(() => void ((document.querySelector(".mermaid > svg") as unknown as { kept: boolean }).kept = true));
    await save(`${diagram}\n\nintro\n\noutro`);
    assert.equal(await browserPage.evaluate(() => document.querySelector("article")!.firstElementChild!.matches(".mermaid")), true);
    assert.equal(await browserPage.evaluate(() => (document.querySelector(".mermaid > svg") as unknown as { kept?: boolean })?.kept), true);
  });

  test("a save replaces only the blocks that changed, so a details the reader opened stays open, and the change is painted", async () => {
    await show(`${DETAILS}\n\nBefore`);
    await openDetails();
    frames.length = 0;
    await save(`${DETAILS}\n\nAfter`);
    assert.ok((await text()).includes("After"));
    assert.equal(await detailsOpen(), true);
    assert.equal(await sameDetails(), true);
    await until(() => frames.length > 0);
  });

  test("a tag left open takes in no more of the file than the browser's own parsing gives it", async () => {
    const body = (last: string) => `<p>left open\n\none\n\ntwo\n\n${last}`;
    await show(body("three"));
    const blocks = () => browserPage.evaluate(() => Array.from(document.querySelector("article")!.children, (block) => block.textContent!.trim()));
    assert.deepEqual(await blocks(), ["left open", "one", "two", "three"]);
    await save(body("three, edited"));
    assert.deepEqual(await marked(), [false, false, false, true]);
  });

  test("white space between inline elements at the top level is kept, also by a save", async () => {
    const images = `<img src="a.svg" alt="a">\n<img src="b.svg" alt="b">\n\n`;
    const between = () => browserPage.evaluate(() => document.querySelector("img")!.nextSibling!.textContent);
    await show(`${images}text`);
    assert.equal(await between(), "\n");
    await save(`${images}edited`);
    assert.equal(await between(), "\n");
  });

  test("meta tags in the file cannot redirect the page", async () => {
    await show('<meta http-equiv="refresh" content="0;url=other.html">\n\n<<meta>meta http-equiv="refresh" content="0;url=other.html">\n\nkept');
    assert.equal(await browserPage.evaluate(() => document.querySelectorAll("article meta").length), 0);
    assert.ok((await text()).includes("kept"));
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual([shownUrl(), blocked], [mdUrl, []]);
  });

  test("styles in the file are dropped, as on GitHub, and those of the math, the code and the tables are not", async () => {
    await show(
      [
        "<style>p { color: rgb(1, 2, 3) }</style>",
        "<title>t</title><base href='https://a.example/'><link rel='stylesheet' href='x.css'>",
        "<script>document.title = 'ran'</script>",
        '<div style="color: rgb(1, 2, 3)">a</div>',
        '<p style="text-align: right" align="center">b</p>',
        '<table><tr><td style="text-align: right" align="center">c</td></tr></table>',
        "text",
        "| d | e |\n| :-: | --: |\n| 1 | 2 |",
        "$\\frac{1}{2}$",
        "```ts\nlet x = 1;\n```",
      ].join("\n\n"),
    );
    const shown = await browserPage.evaluate(() => {
      const article = document.querySelector("article")!;
      const aligned = (selector: string) => Array.from(article.querySelectorAll(selector), (el) => getComputedStyle(el).textAlign);
      const styles = (selector: string) => article.querySelectorAll(`${selector} [style]`).length;
      return {
        dropped: article.querySelectorAll("style, title, base, link, script").length,
        unstyled: Array.from(article.querySelectorAll("[style]")).every((el) => el.closest(".katex, .shiki")),
        colors: Array.from(article.querySelectorAll("div, p"), (el) => getComputedStyle(el).color).filter((c) => c === "rgb(1, 2, 3)"),
        raw: [...aligned("p[align]"), ...aligned("table:not(:has(th)) td")],
        table: [...aligned("th"), ...aligned("table:has(th) td")],
        math: styles(".katex") > 0,
        code: styles(".shiki") > 0,
        title: document.title,
      };
    });
    assert.deepEqual(shown, {
      dropped: 0,
      unstyled: true,
      colors: [],
      raw: ["-webkit-center", "-webkit-center"],
      table: ["-webkit-center", "-webkit-right", "-webkit-center", "-webkit-right"],
      math: true,
      code: true,
      title: "",
    });
  });

  // The pairs are GitHub's own, read from its rendering of public READMEs.
  test("headings get the ids GitHub gives them", async () => {
    const headings = [
      ["Airbnb JavaScript Style Guide() {", "airbnb-javascript-style-guide-"],
      ["Comparison Operators & Equality", "comparison-operators--equality"],
      ["ECMAScript 6+ (ES 2015+) Styles", "ecmascript-6-es-2015-styles"],
      ["Add transparent alpha channel to a themes bg_color", "add-transparent-alpha-channel-to-a-themes-bg_color"],
      ["You Don't Know JS Yet (book series) - 2nd Edition", "you-dont-know-js-yet-book-series---2nd-edition"],
      ["<img src='x.svg'> 3.1 Use ESLint", "-31-use-eslint"],
      ["Thanks to all contributors ❤", "thanks-to-all-contributors-"],
      ["欠点: レプリケーション", "欠点-レプリケーション"],
      ["Node.js Лучшие практики", "nodejs-лучшие-практики"],
      ["Veri Yapısı İşlem Karmaşıklığı", "veri-yapısı-i̇şlem-karmaşıklığı"],
      ["جافا سكريبت خوارزميات  وهياكل البيانات", "جافا-سكريبت-خوارزميات--وهياكل-البيانات"],
      ["Demo", "demo"],
      ["Demo", "demo-1"],
    ];
    await show(headings.map(([text]) => `## ${text}`).join("\n\n"));
    const ids = () => browserPage.evaluate(() => Array.from(document.querySelectorAll("article :is(h1, h2)"), (heading) => heading.id));
    assert.deepEqual(await ids(), headings.map(([, id]) => id));
  });

  test("a heading written in HTML keeps its own id, and one added above renumbers the rest without changing them", async () => {
    const ids = () => browserPage.evaluate(() => Array.from(document.querySelectorAll("article h2"), (heading) => heading.id));
    await show('## Usage\n\n<h2 id="own">Usage</h2>\n\n<h2 align="center">Usage</h2>');
    assert.deepEqual(await ids(), ["usage", "own", "usage-2"]);
    await save('## Usage\n\n## Usage\n\n<h2 id="own">Usage</h2>\n\n<h2 align="center">Usage</h2>');
    assert.deepEqual(await ids(), ["usage", "usage-1", "own", "usage-3"]);
    assert.equal((await marked()).filter(Boolean).length, 1);
  });

  test("a link in a table of contents scrolls to its heading, also by a name that is not ASCII", async () => {
    const top = (id: string) => browserPage.evaluate((i) => Math.round(document.getElementById(i)!.getBoundingClientRect().top), id);
    await show(`[a](#install-it) [b](#使い方)\n\n${paragraphs(0, 40)}\n\n## Install it\n\n${paragraphs(40, 80)}\n\n## 使い方\n\n${paragraphs(80, 120)}`);
    for (const id of ["install-it", "使い方"]) {
      await browserPage.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
      await browserPage.click(`a[href="#${encodeURI(id)}"]`);
      await until(async () => Math.abs(await top(id)) <= 1);
    }
  });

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
    assert.ok(Math.abs((await top("Paragraph 60")) - before) < 1);
    assert.ok(await scrolled() > scrolledBefore);
  });

  test("a save marks the blocks it changed for a moment, in the margin left of them", async () => {
    await show("first\n\nsecond\n\nthird");
    assert.deepEqual(await marked(), [false, false, false]);
    await save("first\n\nsecond, edited\n\nthird\n\nadded");
    assert.deepEqual(await marked(), [false, true, false, true]);
    const shadow = await browserPage.evaluate(() => getComputedStyle(document.querySelector("article")!.children[1]!).boxShadow);
    assert.equal(shadow, "rgb(255, 255, 255) -12px 0px 0px 0px, rgb(47, 129, 247) -16px 0px 0px 0px");
    await until(async () => (await marked()).every((m) => !m), 3000);
  });

  test("t and the first showing of the file mark nothing", async () => {
    await show("text\n\n```ts\nconst x = 1;\n```");
    assert.deepEqual(await marked(), [false, false]);
    await page.setTheme("dark");
    assert.deepEqual(await marked(), [false, false]);
  });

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
    await press("\x04");
    await press("\x04");
    assert.ok(Math.abs((await scrolled()) - 2 * half) < 1);
    await press("\x15");
    assert.ok(Math.abs((await scrolled()) - half) < 1);
    await press("G");
    assert.equal(await atEnd(), true);
    await followed(true);
    await press("g");
    assert.equal(await scrolled(), 0);
    await followed(false);
  });

  test("after G the end stays in view as saves add to the file, and as an image and a diagram grow it after the save", async () => {
    await show(paragraphs(0, 120));
    await press("G");
    await followed(true);
    await save(paragraphs(0, 160));
    assert.equal(await atEnd(), true);
    writeFileSync(join(docs, "tall.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="900"/>');
    await save(`${paragraphs(0, 160)}\n\n![tall](tall.svg)\n\n\`\`\`mermaid\ngraph TD\n  A --> B\n  B --> C\n  C --> D\n\`\`\``);
    await until(() =>
      browserPage.evaluate(() => document.querySelector("img")!.naturalHeight === 900 && document.querySelector("pre.mermaid svg") !== null),
    15000);
    await painted();
    assert.equal(await atEnd(), true);
  });

  test("the wheel up, a key that scrolls up and a click stop following; a scroll down that reaches the end starts it", async () => {
    await show(paragraphs(0, 120));
    await press("G");
    await followed(true);
    await page.mouse({ type: "mouseWheel", x: 100, y: 100, deltaX: 0, deltaY: -200 });
    await followed(false);
    await save(paragraphs(0, 160));
    assert.equal(await atEnd(), false);

    while (!(await atEnd())) await press("\x04");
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
  });

  test("a wheel turned past the end leaves nothing that moves the page after g and a click", async () => {
    await show(paragraphs(0, 120));
    await settles(() => page.mouse({ type: "mouseWheel", x: 100, y: 100, deltaX: 0, deltaY: 100000 }));
    assert.equal(await atEnd(), true);
    await save(paragraphs(0, 121));
    await press("g");
    await page.mouse({ type: "mouseMoved", x: 200, y: 50, button: "none", buttons: 0 });
    await page.mouse({ type: "mousePressed", x: 200, y: 50, button: "left", buttons: 1, clickCount: 1 });
    await page.mouse({ type: "mouseReleased", x: 200, y: 50, button: "left", buttons: 0, clickCount: 1 });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(await scrolled(), 0);
  });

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
    assert.ok(luminance(lightFill) > 128);

    await page.setTheme("dark");
    assert.equal(await browserPage.evaluate(() => getComputedStyle(document.documentElement).backgroundColor), "rgb(13, 17, 23)");
    assert.notEqual(await codeColor(), lightCode);
    assert.equal(await detailsOpen(), true);
    assert.equal(await sameDetails(), true);
    await until(async () => {
      const fill = await nodeFill();
      return fill !== null && luminance(fill) < 128;
    }, 15000);
  });

  test("a details the reader opened stays open when its own text is edited, and when t changes the code inside it", async () => {
    const details = (text: string) => `<details>\n<summary>More</summary>\n\n${text}\n\n\`\`\`ts\nconst x = 1;\n\`\`\`\n\n</details>`;
    await show(`${details("first")}\n\nAfter`);
    await openDetails();
    await save(`${details("second")}\n\nAfter`);
    assert.ok((await text()).includes("second"));
    assert.equal(await detailsOpen(), true);
    await page.setTheme("dark");
    assert.equal(await detailsOpen(), true);
  });

  test("a wide table scrolled sideways stays where it was when one of its cells is edited", async () => {
    const table = (cell: string) => {
      const row = (c: (i: number) => string) => `| ${Array.from({ length: 30 }, (_, i) => c(i)).join(" | ")} |`;
      return [row((i) => `column${i}`), row(() => "---"), row((i) => (i === 0 ? cell : `value${i}`))].join("\n");
    };
    const scrolledLeft = () => browserPage.evaluate(() => document.querySelector("table")!.scrollLeft);
    await show(table("first"));
    await browserPage.evaluate(() => void (document.querySelector("table")!.scrollLeft = 300));
    assert.equal(await scrolledLeft(), 300);
    await save(table("second"));
    assert.ok((await text()).includes("second"));
    assert.equal(await scrolledLeft(), 300);
  });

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
    assert.equal(sizes.page[0], sizes.page[1]!);
    assert.deepEqual(sizes.formulas.map((f) => f.wide), [true, true, false]);
    assert.equal(sizes.formulas.every((f) => f.overflowY === "hidden"), true);
  });

  test("a wide formula scrolled sideways stays where it was when it is edited", async () => {
    const formula = (last: string) => `$$\n${Array.from({ length: 40 }, (_, i) => `a_{${i}}`).join(" + ")} + ${last}\n$$`;
    const scrolledLeft = () => browserPage.evaluate(() => document.querySelector(".katex-display")!.scrollLeft);
    await show(formula("x"));
    await browserPage.evaluate(() => void (document.querySelector(".katex-display")!.scrollLeft = 200));
    assert.equal(await scrolledLeft(), 200);
    await save(formula("y"));
    assert.equal(await scrolledLeft(), 200);
  });

  test("an image replaced on disk is shown anew by the next save, and an edit beside an unchanged one keeps its URL", async () => {
    const image = join(docs, "pic.svg");
    const width = () => browserPage.evaluate(() => document.querySelector("img")?.naturalWidth ?? 0);
    const src = () => browserPage.evaluate(() => document.querySelector("img")!.src);
    writeFileSync(image, svg(40));
    await show("![pic](pic.svg) first");
    await until(async () => (await width()) === 40);
    const first = await src();
    await save("![pic](pic.svg) second");
    assert.ok((await text()).includes("second"));
    assert.equal(await src(), first);
    writeFileSync(image, svg(80));
    await save("![pic](pic.svg) third");
    await until(async () => (await width()) === 80);
  });

  test("an image Node cannot turn into a path is shown by the browser as it is", async () => {
    const sources = ["100%.png", "file://otherhost/x.png", "http://[broken"];
    await show(sources.map((src) => `<img src="${src}">`).join("\n\n") + "\n\nafter\n");
    assert.equal(await browserPage.evaluate(() => document.querySelectorAll("img").length), sources.length);
    assert.ok((await text()).includes("after"));
  });

  test("a link to a fragment scrolls to its target or stays put, and the page keeps showing the file", async () => {
    await show(`[to target](#target) [missing](#missing) [top](#)\n\n${paragraphs(0, 80)}\n\n<a id="target"></a>Target`);
    await browserPage.click('a[href="#target"]');
    await until(async () => (await scrolled()) > 0);
    assert.equal(shownUrl(), mdUrl);

    await browserPage.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
    await browserPage.click('a[href="#missing"]');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await scrolled(), 0);

    await browserPage.evaluate(() => document.querySelector('a[href="#target"]')!.setAttribute("target", "_blank"));
    await browserPage.click('a[href="#target"]');
    await until(async () => (await scrolled()) > 0);
    assert.equal(shownUrl(), mdUrl);

    await browserPage.evaluate(() => scrollTo({ top: 10, behavior: "instant" }));
    await browserPage.click('a[href="#"]');
    await until(async () => (await scrolled()) === 0);
    assert.equal(shownUrl(), mdUrl);

    await save("after the links");
    assert.ok((await text()).includes("after the links"));
  });

  test("a link to another file or a site leaves the page showing the file, and tells where it leads", async () => {
    mkdirSync(join(docs, "sub"), { recursive: true });
    writeFileSync(join(docs, "sub", "メモ 1.md"), "# other");
    const links = [
      { href: "sub/メモ 1.md" },
      { href: "sub/メモ 1.md#part", target: "_blank" },
      { href: "missing.txt" },
      { href: "doc.md?again" },
      { href: "../above.md" },
      { href: "./" },
      { href: "https://example.com/a%20b" },
    ];
    await show(links.map(({ href, target = "_self" }) => `<a href="${href}" target="${target}">link</a>`).join("\n\n"));
    for (const [i, { href }] of links.entries()) {
      blocked.length = 0;
      await (await browserPage.$$("article a"))[i]!.click();
      await until(() => blocked.length > 0);
      assert.deepEqual(blocked, [new URL(href, mdUrl).href]);
      assert.equal(shownUrl(), mdUrl);
    }
    await save("saved after the links");
    assert.ok((await text()).includes("saved after the links"));
  });

  test("a file that cannot be read leaves the page as it was", async () => {
    await show("kept");
    unlinkSync(mdPath);
    await page.reload();
    assert.ok((await text()).includes("kept"));
    await save("back");
    assert.ok((await text()).includes("back"));
  });
});
