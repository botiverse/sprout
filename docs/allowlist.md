# Sprout V2 Public HTML / CSS / SVG Allowlist & Security Boundaries

Sprout V2 renders author JSX inside a clipped card paint boundary (`[data-sprout-content]` with `contain: layout style paint`, `isolation: isolate`, `overflow: clip`). All host chrome rows (header, stage badge, pending/rejection/conflict bars, footer, and visibility/wake transparency) render **outside** `[data-sprout-content]` so card HTML/CSS can neither select nor cover them.

The single source of truth for every allowlist and limit below lives in `@sprout/protocol` (`packages/protocol/src/vnode.ts` and `packages/protocol/src/css.ts`), enforced identically in `@sprout/core` (`sanitizeV2Frame`) and `@sprout/react/static` (`renderStaticTree`).

---

## 1. Containment & Scoping Rules

- **Paint, layout & stacking containment:** `[data-sprout-content]` establishes `contain: layout style paint`, `container-type: inline-size` (`sprout-card`), `isolation: isolate`, and `overflow: clip`. `position: fixed` is contained by the card box, overflow is clipped, and `z-index` stacks only inside the card.
- **Host chrome outside content boundary:** Anything rendered inside the card frame border is author content; host rows (source, saving/rejection/conflict notices, visibility, agent wake notifications) render strictly outside the clipped author content box.
- **Per-mount isolation:** Each mounted card gets a fresh unique prefix (`sp_r<N>_`). All `<style>` rules are scoped inside `@layer sprout-guest { ... }` under `.sp_r<N>_root`, with class tokens (`.sp_r<N>_c-<name>`), element IDs (`#sp_r<N>_<id>`), local `url(#...)` refs, and `@keyframes` names uniquely prefixed per mount so cached snapshots never collide across cards.
- **Root selector rewriting:** Top-level `:root`, `html`, and `body` selectors in `<style>` are rewritten to `.sp_r<N>_root` (so author CSS custom properties work locally without leaking to the host document).
- **Reduced motion override:** Host `REDUCED_MOTION_CSS` declares `@layer sprout-host, sprout-guest;` and places `animation: none !important; transition: none !important;` in `@layer sprout-host`, overriding even guest `!important` animations in `@layer sprout-guest`.

---

## 2. Allowed HTML Tags (`ALLOWED_HTML_TAGS`)

| Category | Tags |
| --- | --- |
| **Structure & sections** | `div`, `span`, `section`, `article`, `header`, `footer`, `nav`, `main`, `aside`, `details`, `summary`, `hr`, `br`, `wbr` |
| **Headings & typography** | `h1`–`h6`, `p`, `blockquote`, `pre`, `code`, `strong`, `b`, `em`, `i`, `u`, `s`, `del`, `ins`, `mark`, `small`, `sub`, `sup`, `abbr`, `cite`, `q`, `time`, `kbd`, `samp`, `var`, `dfn`, `bdi`, `bdo`, `ruby`, `rt`, `rp`, `data` |
| **Lists** | `ul`, `ol`, `li`, `dl`, `dt`, `dd` |
| **Tables** | `table`, `thead`, `tbody`, `tfoot`, `tr`, `th`, `td`, `caption`, `colgroup`, `col` |
| **Forms & controls** | `form`, `label`, `input`, `textarea`, `button`, `select`, `option`, `optgroup`, `fieldset`, `legend`, `output`, `progress`, `meter` |
| **Links, figures & images** | `a`, `img`, `figure`, `figcaption`, `picture` |
| **Card stylesheet** | `style` (plain text children only; sanitized & scoped into `@layer sprout-guest`) |

**Explicitly excluded HTML tags (always blocked):**
`script`, `iframe`, `frame`, `frameset`, `object`, `embed`, `link`, `meta`, `base`, `portal`, `dialog`, `title` (outside `<svg>`), `template`, `slot`, `noscript`, `canvas`, `audio`, `video`, `source`, `track`, `marquee`.

### Allowed `<input type="...">` (`ALLOWED_INPUT_TYPES`)
`text`, `search`, `email`, `url`, `tel`, `number`, `range`, `date`, `time`, `datetime-local`, `month`, `week`, `color`, `checkbox`, `radio`, `button`, `submit`, `reset`.

- **`password`, `file`, `hidden`, and `image` inputs are blocked** (the entire `<input>` element is dropped).
- Text `<input>` types and `<textarea>` are routed through `GuardedTextInput` for CJK IME composition safety and unsent draft preservation.
- `<form>` always prevents native browser navigation (`event.preventDefault()`).
- `<button>` defaults to `type="button"`.

---

## 3. Allowed HTML Attributes (`ALLOWED_HTML_ATTRS`)

| Category | Attributes |
| --- | --- |
| **Global** | `id`, `className` (`class` normalized), `style` (plain object), `title`, `lang`, `dir` (`ltr`/`rtl`/`auto`), `role`, `tabIndex`, `hidden`, `data-testid`, `aria-*` |
| **Links & citations** | `href` (on `<a>`: safe `http:`/`https:` or local `#id`), `cite` (on `blockquote`/`q`/`del`/`ins`: safe `http:`/`https:`) |
| **Images** | `src` (on `<img>`: bounded inline static PNG/JPEG/WebP, or host-resolved origin), `alt`, `width`, `height`, `loading="lazy"`, `decoding="async"` |
| **Forms & controls** | `type`, `name`, `value`, `defaultValue`, `checked`, `defaultChecked`, `placeholder`, `disabled`, `readOnly`, `required`, `min`, `max`, `step`, `minLength`, `maxLength`, `rows`, `cols`, `wrap` (`soft`/`hard`), `multiple`, `selected`, `size`, `htmlFor` (`for` normalized), `autoComplete="off"`, `inputMode`, `pattern`, `noValidate`, `label` |
| **Tables** | `colSpan`, `rowSpan`, `scope` (`row`/`col`/`rowgroup`/`colgroup`), `headers` |
| **Lists / misc** | `start`, `reversed`, `open`, `low`, `high`, `optimum`, `dateTime` |

**Explicitly blocked attributes everywhere:**
`popover`, `popoverTarget`, `popoverTargetAction`, `autofocus`, `contentEditable`, `formAction`, `action`, `method`, `encType`, `target`, `ping`, `download`, `srcDoc`, `nonce`, `is`, `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, raw string `on*` attributes, and `data-sprout-*`.

- ID-referencing attributes (`id`, `htmlFor`, `headers`, `aria-labelledby`, `aria-describedby`, `aria-controls`, `aria-owns`, `aria-activedescendant`, and local `a[href="#id"]`) are automatically scoped with the card's per-mount prefix.
- In read-only / preview / `linksHeld` modes, external `<a href>` is stripped and form controls are disabled.
- Blocked `<img src>` values render an accessible fallback `<span role="img" aria-label={alt}>` without making any network request.

---

## 4. Allowed SVG Tags & Attributes

### Controlled SVG Tags (`CONTROLLED_SVG_TAGS`)
`svg`, `g`, `defs`, `symbol`, `use`, `clipPath`, `mask`, `pattern`, `marker`, `linearGradient`, `radialGradient`, `stop`, `path`, `circle`, `ellipse`, `rect`, `line`, `polyline`, `polygon`, `text`, `tspan`, `textPath`, `title`, `desc`.

- Every SVG tag other than `<svg>` is permitted **only inside an `<svg>` ancestor** (`<title>` outside `<svg>` is blocked).
- Excluded: `script`, `foreignObject`, `image`, `feImage`, `a`, `animate*`, `set` (SMIL), `iframe`.
- Local `#id` `href` is permitted only on `use`, `linearGradient`, `radialGradient`, `pattern`, and `textPath` (`SVG_FRAGMENT_REF_TAGS`), and is scoped per mount.

### Allowed SVG Props (`ALLOWED_SVG_PROPS`)
`id`, `className`, `style`, `viewBox`, `width`, `height`, `x`, `y`, `x1`, `y1`, `x2`, `y2`, `dx`, `dy`, `cx`, `cy`, `r`, `rx`, `ry`, `d`, `points`, `href` (local `#id` only), `fill`, `stroke`, `strokeWidth`, `strokeLinecap`, `strokeLinejoin`, `strokeDasharray`, `strokeDashoffset`, `opacity`, `fillOpacity`, `strokeOpacity`, `fillRule`, `clipRule`, `clipPath`, `mask`, `markerStart`, `markerMid`, `markerEnd`, `patternUnits`, `patternContentUnits`, `markerWidth`, `markerHeight`, `refX`, `refY`, `orient`, `startOffset`, `transform` (disallowed on root `<svg>`), `textAnchor`, `dominantBaseline`, `fontSize`, `fontWeight`, `fontFamily`, `fontStyle`, `letterSpacing`, `offset`, `stopColor`, `stopOpacity`, `gradientUnits`, `preserveAspectRatio`, `role`, `aria-label`, `aria-hidden`.

---

## 5. CSS Rules (`<style>` & Inline `style={{ ... }}`)

- **Allowed at-rules:** `@media`, `@supports`, `@container`, and `@keyframes` (prefixed per mount).
- **Blocked at-rules:** `@import`, `@font-face`, `@namespace`, `@charset`, `@page`, `@property`, `@layer` (outer `@layer sprout-guest` wrapper is host-managed).
- **Forbidden CSS properties (`FORBIDDEN_CSS_PROPERTIES`):**
  `view-transition-name`, `view-transition-class`, `-webkit-view-transition*`, `anchor-name`, `position-anchor`, `position-area`, `position-try`, `position-try-fallbacks`, `position-try-order`, `position-try-*`, `position-visibility`, `behavior`, `-moz-binding`.
- **Forbidden pseudo-elements:** `::view-transition*`, `::backdrop`.
- **Blocked resource functions (`CSS_RESOURCE_FUNCTIONS`):** `image-set()`, `image()`, `cross-fade()`, `element()`, `paint()`, `src()`, `image-rect()`, `expression()`.
- **Allowed `url(...)` values:** ONLY local `#id` fragments (scoped per mount) or validated bounded inline raster images (`data:image/png;base64,...`, `data:image/jpeg;base64,...`, `data:image/webp;base64,...`). Remote `http(s):` URLs, SVG data URLs, and animated PNG/WebP are rejected.
- **Parser hardening:** Backslash CSS escapes outside quoted strings, unterminated strings/comments, unbalanced `()`/`[]`/`{}`, nested rule blocks inside declarations, and quote-brace breakouts (`content: "}"`) are all rejected before emission.

---

## 6. Catalog Components (`raft-ui@1`)

- Registered PascalCase catalog components accept their declared schema props plus optional sanitized `style` (plain object) and scoped `className`.
- Portal overlays (`Tooltip`, `Popover`, `Select`) do **not** apply author `style`/`className` to their portal containers or host-owned `sourceFooter`.

---

## 7. Hard Limits

| Limit | Constant | Value |
| --- | --- | --- |
| Max VNode count per frame | `MAX_VNODE_COUNT` | `2,000` |
| Max tree depth | `MAX_VNODE_DEPTH` | `32` |
| Max keys per props/events/slots/style map | `MAX_VNODE_KEYS_PER_MAP` / `MAX_STYLE_PROPS` | `256` |
| Max `<style>` text per block | `MAX_STYLE_TEXT` | `20,000` chars |
| Max inline CSS value length | `MAX_STYLE_VALUE_CHARS` | `4,096` chars |
| Max inline `data:image/*` URL length | `MAX_DATA_IMAGE_CHARS` | `8,000` chars |
| Max inline raster image dimension | `MAX_INLINE_IMAGE_SIDE` | `2,048` px per side |
| Max inline raster image pixel area | `MAX_INLINE_IMAGE_PIXELS` | `1,048,576` px (1 MP) |
| Max text node / total frame text | `MAX_TEXT_NODE_CHARS` / `MAX_FRAME_TEXT_CHARS` | `16,384` / `131,072` chars |
| Max total prop chars per frame | `MAX_FRAME_PROP_CHARS` | `262,144` chars |
