# Mock kit

For showing Mike an idea for the desktop app that looks like the app. You write a
short HTML file with the parts below; `build` makes one page with the app's own font,
colours, sizes, icons and left bar inside it, and `show_options` runs that page live.

```sh
node shared/mock-kit/mock.mjs new ~/dev/me/misc/<idea>/a.html      # a whole thread, to change
node shared/mock-kit/mock.mjs build ~/dev/me/misc/<idea>/*.html    # into <idea>/built/
node shared/mock-kit/mock.mjs shot ~/dev/me/misc/<idea>/built/*.html   # *.check.png, for you to look at
```

Look at the `.check.png`, fix what's off, then give `show_options` the **built .html**
files, one per option. Never the picture: a page can be clicked, scrolled and marked up.

**A small change to a screen that exists** (a badge, a menu, one more button): draw it on
a real screenshot instead of rebuilding the screen. The mockup is 1280 by 820, and what's
inside goes by `left` and `top` in the screenshot's points:

```html
<tb-mock title="A: a pill" width="1280" height="820">
  <tb-shot story="thread/needs-you"><button class="tb-pill" style="left:500px; top:400px">New</button></tb-shot>
</tb-mock>
```

`build` lists the stories there are if yours isn't one, and says when one is old.

## Tags

Only these four; everything else is a class on plain HTML.

- `<tb-mock title width height theme="dark|light">`: round the whole thing. Dark unless Mike asks.
- `<tb-bar on="Tasks" counts="Tasks:4" dots="Librarian" add="Plugins:plug">`: the window's
  buttons and today's left bar. `add` puts in a new button (name:icon), `on="none"` lights none.
- `<tb-icon name="clock" size="16">`: by the name the Rust code uses (`checklist`) or
  [Lucide's](https://lucide.dev/icons) (`list-checks`).
- `<tb-shot story="inbox/default">…</tb-shot>`: a real screenshot from `.stories/`.

## Classes

`example.html` uses most of them.

- **Window**: `tb-window` holds a `<tb-bar>`, then any of `tb-list`, `tb-main`, `tb-pane`
  (the pane beside the thread) and `tb-rail` (the icons at the right edge, `.on`).
- **List**: `tb-list-head`, `tb-search`, `tb-section` (icon, words, count in a `span`),
  `tb-row` (`.on`, `.unread`) with a `tb-tile` (`.folder`) and a `tb-row-text` of
  `tb-row-title` and `tb-row-line`.
- **Page**: `tb-header`, then `tb-page` (`h1`, `h2`, `tb-item` lines) or a thread:
  `tb-thread` with `tb-user`, `tb-worked`, `tb-reply`, and a `tb-composer`
  (`.needs-you`, `tb-composer-top`, `tb-composer-text`, `tb-composer-controls`, `tb-send`).
- **Card and controls**: `tb-card` (`.needs-you`) with `tb-card-title`; `tb-pill` for a
  card's buttons and `tb-button` (`.small`) elsewhere, each with `.primary`; `tb-tabs`,
  `tb-switch`, `tb-menu` (`kbd`, `hr`), `code`, `tb-code`.
- **Small ones**: `tb-line`, `tb-grow`, `tb-end` (pushed right), and the colours
  `tb-secondary`, `tb-faint`, `tb-accent`, `tb-needs-you`, `tb-failed`, `tb-added`, `tb-removed`.

For anything else write your own CSS from the same values, `var(--tb-hairline)` and so on
(the names are in `tokens.mjs`), not colours or sizes of your own.

## Clicks

`data-show="id"` shows that element, hides what its neighbours show and lights the one
clicked; `data-pick` only lights it; `data-menu="id"` opens a `tb-menu`; a `tb-switch`
turns on and off. Your own `<script>` works too. The page gets no network.

## Staying true to the app

Nothing here is a copy to keep in step. `tokens.mjs` reads the numbers, colours, left bar
and icon names out of `desktop/` each time you build, and
`runner/test/unit/mock-kit.test.ts` fails when one has moved. `icons.json` is the Lucide
icons the app draws (`node shared/mock-kit/icons.mjs` rewrites it), under LICENSE-LUCIDE.
The layout in `kit.css` is written by hand from the Rust: when a screen's layout changes,
fix it here.
