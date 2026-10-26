# APCA (Bronze Simple)

APCA is checked in addition to WCAG 2 AA, never instead of it. Source:
https://readtech.org/ARC/tests/bronze-simple-mode/

## Levels

| Text | Minimum \|Lc\| |
|---|---|
| Body text (a block of 3 or more lines) | 75 (90 preferred) |
| Other content text | 60 |
| Large text > 36 px | 45 (at most 90) |
| Spot text (disabled, placeholder) | 30 |

The spot-text level is this plugin's decision: ARC counts spot readability as
sub-fluent with no Bronze minimum.

Token pairs have no size or line count, so `dl-contrast: FG BG Lc60` (other text) is the
floor for every text pair; pairs used for body text get `Lc75`. Rendered elements are
checked against their own level by the browser scan below.

## Reading Lc

- The sign is polarity: positive is dark text on a light background, negative is light
  text on a dark one. Gates compare |Lc|.
- Dark themes almost always fail APCA before WCAG: muted text on a dark surface passes
  4.5:1 yet sits near Lc 50. Raise its lightness, not its size.

## Formula 0.0.98G-4g

Colours are sRGB bytes; text is the foreground.

- `Y = 0.2126729·f(r) + 0.7151522·f(g) + 0.0721750·f(b)`, `f(c) = (c/255)^2.4`.
- Black clamp: if `Y < 0.022`, `Y += (0.022 − Y)^1.414`.
- If `|Yb − Yt| < 0.0005`, Lc = 0.
- Background lighter (`Yb > Yt`): `S = (Yb^0.56 − Yt^0.57)·1.14`; Lc = 0 if `S < 0.1`,
  else `(S − 0.027)·100`.
- Otherwise: `S = (Yb^0.65 − Yt^0.62)·1.14`; Lc = 0 if `S > −0.1`, else
  `(S + 0.027)·100`.

Reference values (apca-w3 0.1.9): `#888888` on `#ffffff` Lc 63.06; `#ffffff` on `#888888`
Lc −68.54; `#000000` on `#ffffff` Lc 106.04; `#ffffff` on `#000000` Lc −107.88.

## Browser scan (ui-verify)

`browser_evaluate` this function. It walks visible text nodes, skips text covered by an
opaque element, composites the background up the ancestors (skipping text over images
or gradients, counted in `skipped`), applies opacity to the text colour and returns the
elements below their Bronze level, worst first.

```js
() => {
  const parse = (s) => {
    const m = /^rgba?\(([^)]+)\)$/.exec(s.trim());
    if (!m) return null;
    const v = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat);
    if (v.length < 3 || v.some(Number.isNaN)) return null;
    return { r: v[0], g: v[1], b: v[2], a: v.length > 3 ? v[3] : 1 };
  };
  const mix = (top, bot, a) => ({ r: top.r * a + bot.r * (1 - a),
    g: top.g * a + bot.g * (1 - a), b: top.b * a + bot.b * (1 - a) });
  const apcaLc = (text, bg) => {
    const y = (c) => {
      const f = (x) => (x / 255) ** 2.4;
      const v = 0.2126729 * f(c.r) + 0.7151522 * f(c.g) + 0.072175 * f(c.b);
      return v < 0.022 ? v + (0.022 - v) ** 1.414 : v;
    };
    const yt = y(text), yb = y(bg);
    if (Math.abs(yb - yt) < 0.0005) return 0;
    if (yb > yt) {
      const s = (yb ** 0.56 - yt ** 0.57) * 1.14;
      return s < 0.1 ? 0 : (s - 0.027) * 100;
    }
    const s = (yb ** 0.65 - yt ** 0.62) * 1.14;
    return s > -0.1 ? 0 : (s + 0.027) * 100;
  };
  const bronzeNeed = ({ sizePx, lines, disabled }) =>
    disabled ? 30 : sizePx > 36 ? 45 : lines >= 3 ? 75 : 60;
  const shown = (el) => {
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none' && el.getClientRects().length > 0;
  };
  const opaque = (e) => {
    const s = getComputedStyle(e), c = parse(s.backgroundColor);
    return (c && c.a === 1) || s.backgroundImage !== 'none';
  };
  const name = (e) => e.tagName.toLowerCase() + (e.id ? '#' + e.id : '')
    + (typeof e.className === 'string' && e.className.trim()
      ? '.' + e.className.trim().split(/\s+/).slice(0, 2).join('.') : '');
  const background = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.backgroundImage !== 'none') return null;
      const c = parse(s.backgroundColor);
      if (!c) return null;
      if (c.a > 0) layers.push(c);
      if (c.a === 1) break;
      if (e === document.documentElement) return null;
    }
    if (!layers.length || layers.at(-1).a !== 1) return null;
    return layers.reverse().reduce((bot, top) => mix(top, bot, top.a));
  };
  const items = [], seen = new Set();
  let skipped = 0;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || !node.textContent.trim() || seen.has(el)) continue;
    seen.add(el);
    if (!shown(el)) continue;
    const box = el.getBoundingClientRect();
    if (!box.width || !box.height) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()].filter((r) => r.width && r.height);
    if (!rects.length) continue;
    const x = rects[0].left + rects[0].width / 2, y = rects[0].top + rects[0].height / 2;
    if (x < box.left || x > box.right || y < box.top || y > box.bottom) continue;
    let covered = false;
    for (const e of document.elementsFromPoint(x, y)) {
      if (e === el || el.contains(e) || e.contains(el)) break;
      if (opaque(e)) { covered = true; break; }
    }
    if (covered) continue;
    const bg = background(el);
    const s = getComputedStyle(el), fg = parse(s.color);
    if (!bg || !fg) { skipped += 1; continue; }
    let alpha = fg.a;
    for (let e = el; e; e = e.parentElement) alpha *= parseFloat(getComputedStyle(e).opacity);
    if (alpha < 0.05) continue;
    const sizePx = parseFloat(s.fontSize), weight = Number(s.fontWeight);
    const lines = new Set(rects.map((r) => Math.round(r.top))).size;
    const disabled = Boolean(el.closest(':disabled, [aria-disabled="true"]'));
    const need = bronzeNeed({ sizePx, lines, disabled });
    const lc = Math.abs(apcaLc(mix(fg, bg, alpha), bg));
    if (lc < need) items.push({ text: node.textContent.trim().slice(0, 24),
      lc: Math.round(lc * 10) / 10, need, size: sizePx, weight, where: name(el) });
  }
  items.sort((a, b) => (a.lc - a.need) - (b.lc - b.need));
  return { items, skipped };
}
```

The gate is `items.length === 0` in every colour scheme the product ships. A non-zero
`skipped` means text over images or gradients: check those by eye on the screenshots.
