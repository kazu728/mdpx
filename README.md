# mdpx

Preview your Markdown the way GitHub will render it — math, Mermaid diagrams, and
highlighted code included — without leaving the terminal. The view re-renders every
time you save.

![mdpx demo](./assets/demo.gif)

## Requirements

- A terminal that speaks the kitty graphics protocol (kitty, Ghostty, WezTerm)
- Google Chrome or Chromium — set `PUPPETEER_EXECUTABLE_PATH` if it lives outside the default location
- Node.js >= 24

## Install

```sh
npm install -g mdpx-cli
```

## Usage

```sh
mdpx <file.md>
```

| Key | Action |
| --- | --- |
| Space `Ctrl-D` `Ctrl-U` | half page |
| `g` `G` | top / bottom (`G` follows the end as the file grows) |
| `t` | toggle theme |
| `q` `Ctrl-C` | quit |

The wheel scrolls, a click opens a `<details>`, and a wide table or formula scrolls
sideways under the pointer, as on GitHub. Blocks that changed in the last save are marked
in the left margin for a moment, and text added above the view does not move what you are
reading.

A link within the file scrolls to its target. A link to another file or a site is not
followed; where it leads is shown in the status line.

```sh
mdpx <file.html>
mdpx <file.svg>
```

| Key | Action |
| --- | --- |
| `t` | toggle theme (`prefers-color-scheme`); typed into the page instead while a text field has focus |
| `Ctrl-C` | quit |

An HTML page (`.html`, `.htm`) or an SVG opens in Chrome as it is and fills the pane,
redrawn whenever Chrome repaints it. Saving the file reloads the page where it was scrolled.
Clicks, drags, the wheel and typing go to the page; the keys it gets are text, Enter, Tab,
Backspace, the arrows and Page Up / Page Down. Navigation away from local files is blocked,
and the blocked URL is shown in the status line.

## Architecture

Markdown is compiled to HTML one top-level block at a time, and each block is keyed by a
hash of its HTML and of the versions of the local images it shows. One headless Chrome page
stays open for the whole session. A save replaces only the blocks whose keys changed, so a
`<details>` you opened and a table you scrolled stay as they were. Chrome sends the page as
a frame whenever it paints, and the terminal draws the frame; the wheel, clicks and keys go
back to the page. HTML and SVG files are shown the same way, without the rendering.

```mermaid
sequenceDiagram
    participant U as user
    participant P as mdpx
    participant C as headless Chrome
    participant T as terminal

    U->>P: save file.md
    P->>P: render blocks, hash each one
    P->>C: replace the blocks whose keys changed
    C-->>P: frame of the painted page
    P->>T: draw the frame
    U->>T: wheel, click or key
    T->>P: report it
    P->>C: pass it to the page
    C-->>P: frame of the painted page
    P->>T: draw the frame
```
