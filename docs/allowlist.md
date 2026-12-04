# Sprout V2 Public HTML / CSS / SVG Allowlist & Security Boundaries

Sprout V2 renders author JSX inside a clipped card paint boundary (`[data-sprout-content]` with `contain: layout style paint`, `isolation: isolate`, `overflow: clip`). All host chrome rows (header, stage badge, saving/rejection/conflict/removed-undo/retry bars, footer, and visibility/wake transparency) render **strictly outside** `[data-sprout-content]` on full-bleed `--sprout-bg-raised` strips flush to the card border so card HTML/CSS can neither select, style, nor overlay them.

The single source of truth for every allowlist and limit below lives in `@sprout/protocol` (`packages/protocol/src/vnode.ts` and `packages/protocol/src/css.ts`), enforced identically in `@sprout/core` (`sanitizeV2Frame`) and `@sprout/react/static` (`renderStaticTree`).

---

## 1. Containment & Scoping Rules

- **Paint, layout & stacking containment:** `[data-sprout-content]` establishes `contain: layout style paint`, `container-type: inline-size` (`sprout-card`), `isolation: isolate`, and `overflow: clip`. `position: fixed` is contained by the card box, overflow is clipped, and `z-index` stacks only inside the card.
- **No host buttons or host action/status/trust lines inside `[data-sprout-content]`:** All host buttons and every host status, action, or trust line (`Saving…`, rule rejections, `Couldn't save · Retry`, `Removed "…" · Undo`, `Use mine / Use "…"'s`, unsupported-component notice `[data-sprout-notice]`, slow-card pause bar `[data-sprout-slow-fallback]`, visibility, and agent wake notices) render **strictly outside** `[data-sprout-content]` on edge-to-edge `--sprout-bg-raised` strips so author content cannot overlay or style them (when mounting `<SproutStaticView framed={false}>`, `[data-sprout-notice]` renders as an unstyled sibling `<div>` outside `[data-sprout-root]`, and custom-framed hosts must style it as a host row outside the content box). Inside `[data-sprout-content]`, controls retain only passive state: the user's live input draft (kept in place on `ifSeq` conflict without rollback so the user can edit and click `"Use mine"`), faint pending opacity via `data-sprout-pending`, and passive neutral conflict outline via `data-sprout-conflict-field` + `aria-describedby` pointing to the out-of-box conflict explanation (never warning/error color or `aria-invalid`). Passive read-only result marks (`"Your choice"` / `"你的选择"`) and full-card error/plain-text fallback replacement (when no author content renders) remain inside the card body.
- **Untrusted values in out-of-box host rows (`raft-design#1618` "Words that aren't the host's"):** Item names (<= 48 graphemes), other people's names (<= 40 graphemes in the explanation row, truncated to <= 16 graphemes with `…` inside the `"Use …'s"` button), stage names (<= 48 graphemes), and remote field values (<= 200 graphemes) are sanitized via `sanitizeHostDisplayText`, truncated by **both** Unicode grapheme clusters (`Intl.Segmenter` — never splitting flags or ZWJ family emoji) and a code-point cap (`max(2×graphemes, 16)`) so mega-graphemes (e.g. repeated Jamo/Thai/ZWJ sequences) cannot blow out host layout, and rendered inside isolated `<bdi data-sprout-host-token="">` chips (`fill-muted` fill, `radius-sticker` corners, `foreground` ink over `foreground-hint` host text, `box-decoration-break: clone` for wrapped values) instead of quote punctuation so no character inside author text can break visual or bidi boundaries. Inside buttons (`"Use Martin's"`, `"Move to Closed"`), names render inside a clamped plain `<bdi>` with `max-width` + `text-overflow: ellipsis` (button border is the boundary, no chip box or quotes). On `ifSeq` conflict, clicking `"Use mine"` re-runs the conflicting input's own card handler against the live draft and submits only the op that handler emits for the conflicting state; if the handler emits no valid op for the current draft (including an empty numeric input coerced to `0` — an empty number box is never `0`; clearable fields emit `set(null)` / `clear`, non-clearable fields switch to the unaccepted-draft row), `"Use mine"` is hidden and the row explains that the card doesn't accept the current draft (leaving only `"Use …'s"`). When more than 3 footer status/action rows are active simultaneously, rows past the first 3 fold into a clickable `"还有 N 项"` / `"N more"` row.
- **Per-mount SSR-stable isolation:** Each mounted card uses an explicit `scopeSeed` (`messageId` / `sourceHash`) combined with React `useId()` to derive a deterministic per-mount scope prefix (`sp_<hash>_<id>_`) that never changes across frames (keeping CSS animations running) and never collides across SSR cards or React roots, plus client-side duplicate-root deduplication. Catalog form controls (`Input`, `Textarea`, `Select`) also scope their internal `<label htmlFor>` / `id` pairs with `${scopePrefix}ctl_${reactId}` so cards mounted in separate React roots never collide on bare React `useId()` (`_R_p_`), and the `ctl_` prefix is reserved out of author element IDs (`isSafeElementId` / `scopeCss`) so author `id="ctl_..."` can never collide with host catalog controls in the same card. On unseeded `<SproutStaticView>` renders during SSR (before client mount), author `<style>` blocks, `id`, `name`, `htmlFor`/`headers`/`aria-*` ID references, catalog control IDs, local `#id` links/SVG `href`/`url(#...)` refs, and `<use>` elements are all stripped so multiple unseeded SSR cards can never collide on labels, radio groups, or SVG defs; once mounted on the client, unseeded cards allocate one stable per-mount prefix and restore scoping. All `<style>` rules are scoped inside `@layer sprout-guest { ... }` under `.sp_<...>_root`, with class tokens, element IDs, attribute selectors (`[name=]`, `[id=]`, `[for=]`, `[href="#..."]`), local `url(#...)` refs, and `@keyframes` names uniquely prefixed per mount.
- **Host slow-card circuit breaker (`slowCardMs`):** `<SproutStaticView>` and `<SproutView>` guard against slow cards via a two-stage, single-card attribution flow so a card is **only** paused for its own cost — never for an unrelated host stall or slow sibling card:
  1. Initial commit checks synchronous render duration and visible-tab render+paint latency (`rAF -> setTimeout(0)`, aborted whenever `document.visibilityState !== "visible"`). Crossing `slowCardMs` (default `1,500 ms`; `<= 0` disables) marks the card as a **suspect** without blanking or flashing it.
  2. Suspects enter a serialized module-level verification queue processed one card at a time in separate macrotasks: each card mounts a read-only probe into an invisible (`opacity: 0.001; contain: strict`) closed ShadowRoot via React `createPortal` (leaving the live card DOM, focus, and IME untouched) to measure ONLY that card's own JS/React render + commit + Style/Layout/Paint cost. Only if this isolated measurement also exceeds `slowCardMs` is the card paused — unmounting `[data-sprout-root]`, suspending QuickJS guest timers in `<SproutView>`, preserving plain-text `fallbackText` if declared, and rendering an out-of-box `[data-sprout-slow-fallback]` bar with a `Retry` / `重试` button.
  3. Pauses persist in-memory for the current browser session keyed by `slowResetKey` (`scopeSeed` / card+source; bounded to 512 entries, or controlled via `slowPaused`) so virtualized-list unmount/remount and channel revisits stay paused without re-hanging. Clicking `Retry` clears the session record and re-arms verification; restarting the app starts fresh.
  4. **Explicit limits (what this circuit breaker CANNOT catch):** (a) **Main-thread only** — it observes JS render and main-thread Style/Layout/Paint, NOT off-main-thread raster/compositor-thread stalls (such as scaled sub-pixel SVG `strokeDasharray` where `rAF` can still tick normally while tiles stall); (b) **Post-facto** — even on the main thread, detection and isolated verification occur *after* the first slow frame completes, so it prevents repeated hangs rather than preempting a single first-paint hang mid-frame. Features capable of single-frame or raster-thread hangs therefore cannot be re-enabled on the strength of this circuit breaker alone.
- **Root selector rewriting & layer ordering:** Top-level `:root`, `html`, and `body` selectors in `<style>` are rewritten to `.sp_<...>_root`; root sibling combinators (`:root ~ *`, `html + *`, `body ~ *`) and leading combinators (`~ *`, `+ *`, `> *`) are rejected. Every emitted author `<style>` prepends `@layer sprout-host,sprout-guest;` before `@layer sprout-guest{...}` so host `REDUCED_MOTION_CSS` (`@layer sprout-host`) overrides even guest `!important` animations in both framed and unframed (`framed={false}`) mounts regardless of mount order.
- **In-card anchor scrolling:** Local `<a href="#id">` primary clicks scroll the scoped target element inside the card without mutating `window.location.hash`, and middle-clicks (`auxclick`) are prevented from opening a new tab.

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
- **`autoComplete="off"`** is always enforced on `<input>`, `<textarea>`, and `<form>` (blocks credential autofill phishing).
- Text `<input>` types and `<textarea>` are routed through `GuardedTextInput` for CJK IME composition safety and unsent draft preservation.
- **Nested `<form>` inside `<form>` is blocked** in all three layers (`validateVNodeTree`, `sanitizeV2Frame`, `renderStaticTree`).
- `<form>` always prevents native browser navigation (`event.preventDefault()` + `event.stopPropagation()` on React `onSubmit`, backed by a native capture-phase `submit` listener on `[data-sprout-root]`).
- `<button>` defaults to `type="button"`; `<button type="submit|reset">` and `<input type="submit|reset">` without an author `<form>` ancestor downgrade to `type="button"`, and `Enter` in an orphan card `<input>` (framed or unframed) is prevented from submitting any enclosing host `<form>`.

---

## 3. Allowed HTML Attributes (`ALLOWED_HTML_ATTRS`)

| Category | Attributes |
| --- | --- |
| **Global** | `id`, `className` (`class` normalized), `style` (plain object), `title`, `lang`, `dir` (`ltr`/`rtl`/`auto`), `role`, `tabIndex`, `hidden`, `data-testid`, `aria-*` |
| **Links & citations** | `href` (on `<a>`: safe `http:`/`https:` or local `#id`), `cite` (on `blockquote`/`q`/`del`/`ins`: safe `http:`/`https:`) |
| **Images** | `src` (on `<img>`: bounded inline static PNG/JPEG/WebP, or host-resolved origin), `alt`, `width`, `height`, `loading="lazy"`, `decoding="async"` |
| **Forms & controls** | `type`, `name` (only on `NAME_SCOPED_HTML_TAGS`, scoped per mount), `value`, `defaultValue`, `checked`, `defaultChecked`, `placeholder`, `disabled`, `readOnly`, `required`, `min`, `max`, `step`, `minLength`, `maxLength`, `rows`, `cols`, `wrap` (`soft`/`hard`), `multiple`, `selected`, `size`, `htmlFor` (`for` normalized), `autoComplete="off"`, `inputMode`, `pattern`, `noValidate`, `label` |
| **Tables** | `colSpan`, `rowSpan`, `scope` (`row`/`col`/`rowgroup`/`colgroup`), `headers` |
| **Lists / misc** | `start`, `reversed`, `open`, `low`, `high`, `optimum`, `dateTime` |

**Explicitly blocked attributes everywhere:**
`popover`, `popoverTarget`, `popoverTargetAction`, `autofocus`, `contentEditable`, `formAction`, `action`, `method`, `encType`, `target`, `ping`, `download`, `srcDoc`, `nonce`, `is`, `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, raw string `on*` attributes, and `data-sprout-*`.

- **`name` scoping (`NAME_SCOPED_HTML_TAGS`):** `name` is permitted only on `input`, `textarea`, `select`, `button`, `fieldset`, `output`, and `details`, and is always scoped with the card's per-mount prefix (prevents cross-card radio/details collisions and blocks `<form name>` / `<img name>` `document.*` DOM clobbering).
- ID-referencing attributes (`id`, `htmlFor`, `headers`, `aria-labelledby`, `aria-describedby`, `aria-controls`, `aria-owns`, `aria-activedescendant`, `aria-details`, `aria-errormessage`, `aria-flowto`, and local `a[href="#id"]`) are automatically scoped with the card's per-mount prefix.
- In read-only / preview / `linksHeld` modes, external `<a href>` is stripped and form controls are disabled.
- Blocked `<img src>` values render an accessible fallback `<span role="img" aria-label={alt}>` without making any network request.

---

## 4. Allowed SVG Tags & Attributes

### Controlled SVG Tags (`CONTROLLED_SVG_TAGS`)
`svg`, `g`, `defs`, `symbol`, `use`, `clipPath`, `linearGradient`, `radialGradient`, `stop`, `path`, `circle`, `ellipse`, `rect`, `line`, `polyline`, `polygon`, `text`, `tspan`, `textPath`, `title`, `desc`.

- Every SVG tag other than `<svg>` is permitted **only inside an `<svg>` ancestor** (`<title>` outside `<svg>` is blocked).
- Excluded: `script`, `foreignObject`, `image`, `feImage`, `a`, `animate*`, `set` (SMIL), `iframe`, and inherited SVG container tags `pattern`, `mask`, `marker` (deferred to a dedicated follow-up PR with instance-expansion budgets).
- Local `#id` `href` is permitted only on `use`, `linearGradient`, `radialGradient`, and `textPath` (`SVG_FRAGMENT_REF_TAGS`), and is scoped per mount.
- **Unified SVG reference graph, keep-first unique IDs & fan-out cost budget (`analyzeSvgRefGraph`, `MAX_SVG_USE_EXPANDED = 4,000`, `MAX_SVG_PATH_D_CHARS = 16,384`, `MAX_SVG_TOTAL_GEOMETRY_CHARS = 65,536`):**
  - Element `id`s use strictly injective prefixing (`${prefix}${rawId}`, zero hashing; overlong IDs are rejected rather than hashed) and uniqueness is enforced on the final prefixed DOM `id` across the entire card (HTML, SVG, catalog components, and `slots`). Duplicate `id`s are rejected in `validateVNodeTree`; in `sanitizeV2Frame` and `renderStaticTree`, the **first** occurrence in document order is kept and later duplicates have their `id` stripped with a clear diagnostic (defeating decoy shadowing while preserving repeated SVGO/Figma `<linearGradient id="paint0">` exports).
  - `fill` / `stroke` / `stopColor` `url(#...)` and `<style>` `url(#...)` may target **only** safe acyclic `<linearGradient>` / `<radialGradient>` chains (max 8 hops).
  - `clipPath` (prop or inline `style.clipPath`) `url(#...)` may target **only** a leaf `<clipPath>` (containing no `<use>`, no `<text>`/`<tspan>`/`<textPath>`, and no nested `<clipPath>` or clip-path refs).
  - `<use href="#...">` targets may **not** contain `<use>`; they may reference safe acyclic gradients and safe leaf `<clipPath>` elements (or embed a leaf `<clipPath>`), with full geometry AND text-length cost (`ceil(text.length / 2)`) charged against the expanded budget.
  - `<path d>` and `<polygon>`/`<polyline points>` are capped at `16,384` chars per element and `65,536` total geometry chars per card, and combined expanded geometry/text/node cost across all `<use>` and `clipPath` references is capped at `4,000`.
  - SVG `strokeDasharray` and `strokeDashoffset` (along with CSS `stroke-dasharray` and `stroke-dashoffset`) are excluded from the allowlist in this PR (see Known Limitations; HTML dashed borders remain allowed).

### Allowed SVG Props (`ALLOWED_SVG_PROPS`)
`id`, `className`, `style`, `viewBox`, `width`, `height`, `x`, `y`, `x1`, `y1`, `x2`, `y2`, `dx`, `dy`, `cx`, `cy`, `r`, `rx`, `ry`, `d` (<= 16,384 chars), `points` (<= 16,384 chars), `href` (local `#id` only), `fill`, `stroke`, `strokeWidth`, `strokeLinecap`, `strokeLinejoin`, `opacity`, `fillOpacity`, `strokeOpacity`, `fillRule`, `clipRule`, `clipPath`, `startOffset`, `transform` (disallowed on root `<svg>`), `textAnchor`, `dominantBaseline`, `fontSize`, `fontWeight`, `fontFamily`, `fontStyle`, `letterSpacing`, `offset`, `stopColor`, `stopOpacity`, `gradientUnits`, `preserveAspectRatio`, `role`, `aria-label`, `aria-hidden`.

---

## 5. CSS Rules (`<style>` & Inline `style={{ ... }}`)

- **Allowed at-rules:** `@media`, `@supports`, `@container`, and `@keyframes` (prefixed per mount).
- **Blocked at-rules:** `@import`, `@font-face`, `@namespace`, `@charset`, `@page`, `@property`, `@layer` (outer `@layer sprout-host,sprout-guest;` and `@layer sprout-guest` are host-managed).
- **Allowed pseudo-elements (`ALLOWED_PSEUDO_ELEMENTS` allowlist):** Only `::before`, `::after`, `::placeholder`, `::marker`, `::selection`, `::first-line`, and `::first-letter` are allowed. All other pseudo-elements — including `::picker(select)`, `::view-transition*`, `::backdrop`, and any functional `::name(...)` — are rejected.
- **Canonical inline `style` keys & forbidden CSS properties (`FORBIDDEN_CSS_PROPERTIES`):** Every non-custom inline `style` key is canonicalized to one unique kebab-case property name (including missing-dash vendor prefixes such as `webkit-text-security` -> `-webkit-text-security`), checked against `FORBIDDEN_CSS_PROPERTIES` (both verbatim and vendor-stripped), and emitted strictly under its canonical React camelCase key (`WebkitAnimation`, `WebkitLineClamp`, `backgroundColor`, `float`) — never the author's raw spelling. Non-CSS `CSSStyleDeclaration` / prototype keys (`length`/`Length`, `parentRule`/`ParentRule`, `setProperty`/`SetProperty`, `cssText`, `cssRules`, `constructor`, etc.) and mixed hyphen + uppercase keys are dropped. Forbidden properties: `view-transition-*`, `anchor-name`, `anchor-scope`, `position-anchor`, `position-area`, `inset-area`, `position-try*`, `position-visibility`, `timeline-scope`, `app-region` / `-webkit-app-region` / `webkitAppRegion`, `text-security` / `-webkit-text-security`, `user-modify` / `-webkit-user-modify` / `-moz-user-modify`, `behavior`, `binding` / `-moz-binding`, `css-text`, CSS `d`, `stroke-dasharray`, and `stroke-dashoffset`. Safe vendor-prefixed properties (e.g. `-webkit-line-clamp`, `-webkit-background-clip`, `-webkit-box-orient`) and empty custom properties (e.g. `--tw-ring-inset: ;`) are allowed in both `<style>` and inline `style`.
- **Forbidden CSS identifier values (`FORBIDDEN_CSS_IDENT_VALUES`):** `base-select` (blocked in both direct properties like `appearance: base-select` and custom properties `--x: base-select` so `appearance: var(--x)` cannot spawn a top-layer `<select>` picker). Identifiers, functions, hashes, and dimension units containing JS-`trim()` whitespace or Unicode whitespace/format/control chars (`U+00A0`, `U+FEFF`, `U+3000`, `U+2028`, etc.) are rejected and hex-escaped on serialization; leading UTF-8 BOMs (`U+FEFF`) at the start of a `<style>` block are stripped cleanly before tokenizing, and every non-custom inline `style` value enforces `out === out.trim()`.
- **Blocked & bounded CSS functions (`CSS_RESOURCE_FUNCTIONS`, `CSS_SHAPE_FUNCTIONS`):** `image-set()` (including `-webkit-image-set()`), `image()`, `cross-fade()`, `element()`, `paint()`, `src()`, `image-rect()`, `expression()`, `anchor()`, `anchor-size()`, `ident()`, vendor-prefixed `-*-url()`, and `attr()` outside a narrow scalar type allowlist (`string`, `raw-string`, `number`, `integer`, `length`, `percentage`, `angle`, `time`, `color`; blocks `type(<custom-ident>)`, `type(<url>)`, `type(<image>)`, `type(*)`, and keyword unions). CSS shape functions (`path()`, `polygon()`, `shape()`) disallow `var()`/`attr()`/`env()`/`if()` inside their arguments and are capped at `256` chars per call (`MAX_CSS_SHAPE_CHARS`) and `1,024` total chars card-wide across all `<style>` blocks and inline `style` objects (`MAX_CSS_SHAPE_TOTAL_CHARS`); `clip-path`, `offset-path`, `offset`, and `shape-outside` likewise reject `var()`/`attr()`/`env()`/`if()` values so custom properties cannot expand unbounded shapes.
- **Allowed `url(...)` values:** ONLY local `#id` fragments (scoped per mount) or validated bounded inline raster images (`data:image/png;base64,...`, `data:image/jpeg;base64,...`, `data:image/webp;base64,...`). Remote `http(s):` URLs, SVG data URLs, and animated PNG/WebP are rejected.
- **CSS Syntax Level 3 token-only pipeline & canonical re-serialization:** Both `<style>` blocks and inline `style` values pass through a single-pass W3C CSS Syntax Level 3 tokenizer (normalizing `\r\n`/`\r`/`\f`, discarding comments once, tokenizing unquoted `url(...)` strictly per §4.3.6 with no comment support inside unquoted URLs, and decoding escapes per §4.3.7), token-only validation and selector/attribute scoping (`#id`, `.class`, `[name=]`, `[id=]`, `[for=]`, `[href="#..."]`), and canonical token re-serialization (never forwarding raw author CSS text, escaping `<` as `\3c ` in strings/idents, preserving CSSOM round-trip escapes for `\-` and `1\65 3`, and separating tokens so `/*`, `</`, `<!`, `-->` can never be synthesized). Unterminated comments/strings/urls, unbalanced or interleaved `()`/`[]`/`{}`, nesting > 32, nested rule blocks inside declarations, and inline `style` values containing `;` or `!` are rejected.

---

## 6. Catalog Components (`raft-ui@1`)

- Registered PascalCase catalog components accept their declared schema props plus optional sanitized `style` (plain object) and scoped `className`.
- Portal overlays (`Tooltip`, `Popover`, `Select`) do **not** apply author `style`/`className` to their portal containers or host-owned `sourceFooter`. `Popover` applies only the card's per-mount root scope class (`.sp_<id>_root`) to `[data-sprout-popover-body]` so author `<style>` class selectors work inside popover content without reaching `PopoverContent` or `[data-sprout-source-footer]`.

---

## 7. Hard Limits

| Limit | Constant | Value |
| --- | --- | --- |
| Max VNode count per frame | `MAX_VNODE_COUNT` | `2,000` |
| Max tree depth | `MAX_VNODE_DEPTH` | `32` |
| Max SVG `<use>`/`clipPath` expanded geometry/text cost | `MAX_SVG_USE_EXPANDED` | `4,000` |
| Max SVG `<path d>` / `points` length | `MAX_SVG_PATH_D_CHARS` / `MAX_SVG_TOTAL_GEOMETRY_CHARS` | `16,384` / `65,536` chars |
| Max CSS `path()` / `polygon()` / `shape()` length | `MAX_CSS_SHAPE_CHARS` / `MAX_CSS_SHAPE_TOTAL_CHARS` | `256` per call / `1,024` card-wide |
| Max author / final scoped element `id` length | `SAFE_ELEMENT_ID_RE` / `MAX_SCOPED_ELEMENT_ID_CHARS` | `64` / `128` chars (no hashing) |
| Max keys per props/events/slots/style map | `MAX_VNODE_KEYS_PER_MAP` / `MAX_STYLE_PROPS` | `256` |
| Max `<style>` text per block (input & canonical output) | `MAX_STYLE_TEXT` | `20,000` chars |
| Max inline CSS value length | `MAX_STYLE_VALUE_CHARS` | `4,096` chars |
| Max inline `data:image/*` URL length | `MAX_DATA_IMAGE_CHARS` | `8,000` chars |
| Max inline raster image dimension | `MAX_INLINE_IMAGE_SIDE` | `2,048` px per side |
| Max inline raster image pixel area | `MAX_INLINE_IMAGE_PIXELS` | `1,048,576` px (1 MP) |
| Max text node / total frame text (incl. `<style>`) | `MAX_TEXT_NODE_CHARS` / `MAX_FRAME_TEXT_CHARS` | `16,384` / `131,072` chars |
| Max total prop chars per frame | `MAX_FRAME_PROP_CHARS` | `262,144` chars |

---

## 8. Known Limitations

- **Repeated large SVG sprite icons hit `MAX_SVG_USE_EXPANDED` (`4,000`):** Every `<use href="#icon">` charges the target's geometry cost (`1 + ceil(d.length / 32)` per path, plus `ceil(text.length / 2)` for text) against the card-wide `4,000` budget. For example, a sprite `<symbol>` containing a `900`-char `<path d>` costs `31` per `<use>`, so referencing it `150` times keeps the first `~129` instances and drops later `<use>` elements. Keep repeated sprite icons compact or reduce repetition.
- **`clip-path: url(#...)` inside `<style>` stylesheets is dropped:** Stylesheet `url(#...)` references are restricted to safe gradient chains (`<linearGradient>` / `<radialGradient>`), so rules like `.cls { clip-path: url(#clip); }` in `<style>` are stripped. Apply SVG clipping via the `clipPath="url(#clip)"` prop or inline `style={{ clipPath: "url(#clip)" }}` directly on the SVG element instead.
- **Unseeded SSR renders without scoped IDs or `<style>`:** Pass a unique `scopeSeed` (e.g. `messageId`) to `<SproutStaticView>` during SSR whenever cards use `<style>`, `<label htmlFor>`, radio groups, or SVG gradients/clips; without `scopeSeed`, SSR strips `<style>`, `id`, `name`, `for`/ID-list attrs, `#` refs, and `<use>` until client mount to guarantee zero cross-card SSR collision.
- **SVG dashed strokes (`strokeDasharray` / `strokeDashoffset` & CSS `stroke-dasharray` / `stroke-dashoffset`) remain disabled in-process:** Under large `viewBox` scales, `transform: scale(...)`, `zoom`, or tiny `font-size` `em` units, nominal dash values expand into millions of sub-pixel dashes during Chromium Skia rasterization (6.6s–60s+ on a single 2-node path). Because the host slow-card circuit breaker (`slowCardMs`) only observes main-thread work and only reacts *after* a slow frame completes, it can neither see off-main-thread raster-thread hangs (where `rAF` may still tick at ~20ms) nor preempt a first-paint 6–60s+ hang. SVG dashed strokes therefore remain excluded in-process until out-of-process iframe isolation lands. HTML dashed borders (`border-style: dashed`) are unaffected and remain supported.
- **Unquoted font-family names with full-width spaces:** Identifiers containing Unicode whitespace (such as unquoted `font-family: MS　Pゴシック` with `U+3000`) are rejected; quote font names containing spaces (`font-family: "MS　Pゴシック"`).
