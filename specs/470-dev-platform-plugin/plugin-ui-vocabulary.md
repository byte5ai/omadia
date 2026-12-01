# The plugin UI vocabulary

**The contract a distributed plugin's user interface is built against.**
Shipped by C8 (`plan.md` §4.3a). Read this before writing a plugin UI, and
before widening the vocabulary.

---

## The one-paragraph version

A plugin ships **no stylesheet**. `.css` is absent from the plugin-ZIP
extension allowlist, will stay absent, and that absence *is* the enforcement.
A plugin's HTML links `/bot-api/_harness/plugin-ui.css`, which core generates
from a frozen copy of the Lume design tokens (`middleware/assets/plugin-ui/src/`, ADR 0066). Everything a plugin can express is
therefore a token, which is the point: it follows the operator's active
palette and light/dark mode automatically, and it cannot hardcode a hex and
drift. In exchange, a plugin may only use the utility classes listed below,
because Tailwind emits only what it has seen at build time and a plugin
installed at runtime from another repository is never seen.

---

## Where everything lives

| Thing | Path |
|---|---|
| Token bridge | `middleware/assets/plugin-ui/src/tailwind-bridge.css` |
| Design tokens | `middleware/assets/plugin-ui/src/theme.css` |
| Vocabulary source | `middleware/assets/plugin-ui/src/plugin-ui.source.css` |
| Build script | `middleware/scripts/build-plugin-ui-css.mjs` (`npm run plugin-ui:css`) |
| Committed artifact | `middleware/assets/plugin-ui/plugin-ui.css` |
| Served at | `GET /api/_harness/plugin-ui.css` (browser: `/bot-api/…`) |
| Legacy alias | `GET /api/_harness/admin-ui.css` — same bytes |
| Bundle served at | `GET /p/<pluginId>/ui/…` |
| Host page | `/plugin-ui/<pluginId>` in the operator UI (`byte5ai/idaria-admin`) |
| Ingest check | `middleware/src/plugins/tailwindArbitraryValueScan.ts` |
| Worked example | `middleware/test/fixtures/plugin-ui-proof/` |

---

## The hard constraint: no arbitrary values

```
✗ w-[137px]      ✗ bg-[#abc]      ✗ grid-cols-[1fr_2fr]
✗ md:hover:w-[42rem]              ✗ [&>tr]:border-border
```

An *exact* arbitrary value **can** be pre-generated — `@source
inline("w-[137px]")` emits precisely that class. The **unbounded universe** of
them cannot. So an arbitrary value core has not been told about renders
unstyled, silently, on the operator's screen and nowhere else. That is the
worst failure mode available, which is why it is rejected at package ingest
rather than left to discover in production.

The ingest scanner reads the **compiled bundle**, not JSX. By the time a
package arrives, `className={cn('p-4', wide && 'w-[137px]')}` has become the
string literals `"p-4"` and `"w-[137px]"` in `ui/**/*.js`, and both are plain
substrings. Two patterns run:

| Pattern | Matches |
|---|---|
| `(?<![\w:$-])((?:[a-z][a-z0-9]*:)*[a-z][a-z0-9]*(?:-[a-z0-9]+)*-\[[^\]\s"'`]+\])` | `w-[137px]`, `md:hover:bg-[#abc]`, `grid-cols-[1fr_2fr]` |
| `(\[&[^\]\s"'`]*\](?::[a-z0-9[\]&_>-]+)?)` | `[&>tr]:border`, `[&_p]:mt-2` |

### Known limits, stated rather than papered over

- **False positives are possible.** The scan is textual, and text in a bundle
  is not only class names. Prose like `"see step-[2] of the guide"` is
  reported. The mitigation is the report, not the regex: every offender
  carries file, 1-based line and the matched token, so an author sees in one
  glance that the hit is not a class. Two narrowings keep the rate low — the
  utility head must be lower-case-and-dashes (so `arr[i]` and `getFoo[0]`
  never match), and the bracket body may not contain whitespace, quotes or
  backticks (so most prose and most expressions drop out).
  *This is not theoretical: the first run of the proof fixture rejected its
  own explanatory comment.*
- **False negatives are possible**, and that is the safer direction. A bundle
  that assembles a class at runtime defeats any static check. Nothing here
  claims otherwise — the vocabulary is the contract, this is its cheap
  enforcement, and a plugin that routes around it merely ends up unstyled.
- **Only `ui/**/*.js` and `ui/**/*.mjs` are scanned**, capped at 200 files /
  8 MB. A bundle elsewhere is neither scanned nor served.

---

## The vocabulary

Canonical source is `middleware/assets/plugin-ui/src/plugin-ui.source.css`; this table is the
human-readable form of it. Brace ranges expand — `p-{0..12}` means `p-0`
through `p-12`.

**This section is machine-checked.** `middleware/test/pluginUiVocabulary.test.ts`
expands every pattern below and fails if the generated sheet does not contain
the class, so a promise made here cannot quietly go unkept. That check is why
notation must stay expandable: write the alternatives out rather than eliding
them with `…`, or the test refuses the pattern instead of skipping it.

### Layout

| Group | Classes |
|---|---|
| Display | `flex` `inline-flex` `grid` `block` `inline-block` `inline` `contents` `hidden` |
| Flex | `flex-row` `flex-row-reverse` `flex-col` `flex-wrap` `flex-nowrap` `flex-1` `flex-auto` `flex-initial` `flex-none` · `shrink-0/1` `grow-0/1` |
| Alignment | `items-{start,center,end,baseline,stretch}` · `justify-{start,center,end,between,around,evenly}` · `self-{auto,start,center,end,stretch}` |
| Grid | `grid-cols-{1..6}` · `col-span-{1..6}` |
| Gap | `gap-{0..8}` `gap-x-{0..8}` `gap-y-{0..8}` |
| Size | `w-/h-{full,auto,fit,screen}` · `w-/h-{0,1,2,3,4,5,6,8,10,12,16,20,24,32}` · `min-w-/min-h-{0,full}` · `max-w-{none,full,xs,sm,md,lg,xl,2xl,3xl,4xl,5xl,6xl,7xl}` |
| Overflow | `overflow-{auto,hidden,visible,x-auto,y-auto}` |
| Position | `relative` `absolute` `fixed` `sticky` `static` · `inset-/top-/right-/bottom-/left-{0,auto}` · `z-{0,10,20,30,40,50}` |
| Centering | `mx-auto` |

### Spacing

`p-/px-/py-/pt-/pr-/pb-/pl-{0..12}` · `m-/mx-/my-/mt-/mr-/mb-/ml-{0..12}` ·
`space-x-/space-y-{0..6}`

### Typography

| Group | Classes |
|---|---|
| Size | `text-{xs,sm,base,lg,xl,2xl,3xl,4xl}` |
| Weight | `font-{normal,medium,semibold,bold}` |
| Family | `font-{sans,mono,serif}` |
| Align | `text-{left,center,right,justify}` |
| Transform | `truncate` `uppercase` `lowercase` `capitalize` `normal-case` |
| Decoration | `underline` `no-underline` `line-through` `italic` `not-italic` |
| Leading | `leading-{none,tight,snug,normal,relaxed,loose}` |
| Tracking | `tracking-{tighter,tight,normal,wide,wider}` |
| Wrapping | `whitespace-{normal,nowrap,pre,pre-wrap}` · `break-{words,all,keep}` |
| Lists | `list-none` `list-disc` `list-decimal` `list-inside` |
| Numerals | `tabular-nums` |
| Vertical | `align-{top,middle,bottom,baseline}` |

### Colour — the Lume tokens, and only those

There is **no Tailwind palette here**. `bg-blue-500` does not exist and will
not be added. The available colour names are the design system's semantic
roles, each wired to the runtime CSS variable:

| Prefix | Values | Variants |
|---|---|---|
| `bg-` | `bg` `bg-soft` `bg-elevated` `surface` `accent` `accent-hover` `accent-subtle` `danger` `success` `warning` `transparent` | `hover:` `focus:` |
| `text-` | `fg` `fg-strong` `fg-muted` `fg-subtle` `accent` `accent-hover` `danger` `success` `warning` `bg` | `hover:` `focus:` |
| `border-` | `border` `border-strong` `accent` `danger` `success` `warning` `transparent` | `hover:` `focus:` |
| `decoration-` | `accent` `fg-muted` | `hover:` |

### Borders and shape

`border` `border-{0,2,4}` · `border-{t,r,b,l}` ·
`border-{solid,dashed,dotted,none}` ·
`rounded` `rounded-{none,sm,md,lg,xl,full}` ·
`shadow` `shadow-{none,sm,md,lg}` · `divide-y` `divide-x`

### Interaction and state

`opacity-{0,25,50,60,75,100}` (+ `hover:` `focus:`) ·
`cursor-{pointer,default,not-allowed,wait,text}` ·
`select-{none,text,all}` · `pointer-events-{none,auto}` ·
`transition` `transition-{none,all,colors,opacity,transform}` ·
`duration-{75,100,150,200,300,500}` · `ease-{linear,in,out,in-out}` ·
`animate-{none,spin,pulse}` ·
`disabled:{opacity-50,cursor-not-allowed,pointer-events-none}` ·
`focus-visible:outline-none` · `sr-only` `not-sr-only`

### Responsive

Breakpoint prefixes are pre-generated per utility group, not universally —
`xl:` exists on the display utilities and nowhere else.

| Breakpoints | Available on |
|---|---|
| `sm:` `md:` `lg:` `xl:` | `{flex,grid,block,inline-block,hidden}` · `grid-cols-{1..4}` |
| `sm:` `md:` `lg:` | `flex-{row,col}` · `{p,px,py}-{0,2,4,6,8}` · `text-{sm,base,lg,xl,2xl}` · `max-w-{sm,md,lg,xl,2xl,4xl}` |

### Baseline element styling

Plugins get sensible defaults for `body`, headings, `p`, `a`, `code`, `pre`,
`hr`, `table`/`th`/`td`, `input`/`select`/`textarea`/`button` — all
token-driven, all in `@layer base` so any utility class above wins over them.

### `.harness-*` compatibility helpers — frozen

`.harness-admin` `.harness-subtitle` `.harness-empty` `.harness-btn`
`.harness-btn--primary` `.harness-input` `.harness-table`
`.harness-banner-error` `.harness-banner-info`

These exist because shipped plugin admin UIs already link them via
`admin-ui.css`. They are kept so an upgrade does not restyle every installed
plugin, and they are now generated from the same tokens as everything else
rather than hand-mirrored. **New UIs should use the utilities above.** The
helper set is frozen: it will not be extended.

---

## Host theme (ADR 0366)

The sheet a plugin links is served by the **host**, the operator UI the frame sits in. The
host answers `/bot-api/_harness/plugin-ui.css` with core's generated sheet followed by its own
theme. The theme sets only the role variables listed in
`middleware/assets/plugin-ui/host-theme-roles.json` (version 1): colour roles such as `--bg`,
`--fg`, `--fg-muted`, `--accent`, `--border` and the status colours, `--font-sans` and
`--font-mono`, `--radius-*`, `--shadow-*`, and the layout knobs
`--harness-admin-max-width` and `--harness-admin-padding`. Every role has a fallback in this
sheet, so a host that sets none of them, or the middleware reached without a host, still
renders the plugin in the Lume look.

What this means for a plugin author:

- Use the vocabulary and the role-backed colour utilities (`bg-bg`, `text-fg-muted`,
  `border-border` …). Never a hex.
- **No inline styles.** The bundle is served with `style-src 'self'` (no `'unsafe-inline'`),
  so a `style` attribute or a `<style>` element does not apply, and package ingest rejects
  both (`package.ui_markup`), as well as `setAttribute('style', …)` in a script. Layout with
  the utilities (`flex flex-wrap items-end gap-3`, `grid gap-1`). Setting a style through
  the CSSOM (`element.style.x = …`, React's `style` prop) is not blocked, because a scan
  cannot tell it from framework code; it is still against this contract.
- **No page title.** The host shows the plugin's navigation label, breadcrumbs and the
  disclosure above the frame. Ingest rejects an `<h1>` in the bundle's HTML
  (`package.ui_markup`); a heading an SPA renders at runtime is not checked. Start with the
  content (a short description in `.harness-subtitle` is fine).
- **Day, night and language come from the host.** The frame is same-origin, so the host
  sets `data-theme`, `data-palette` and `lang` on the plugin's `<html>` on load and on
  every change. A plugin does not need to read `?theme=`; it reads `?locale=` (or `lang`)
  for its own texts, and may still announce `idaria:plugin-ui:ready` to keep its state
  across changes (see "Live appearance updates" below).

## What a plugin ships

```
my-plugin.zip
├── manifest.yaml
├── package.json
├── dist/plugin.js
└── ui/
    ├── index.html            ← links /bot-api/_harness/plugin-ui.css
    └── assets/
        ├── app-7c1f4b2e.js   ← hashed → cached immutably
        └── logo.svg
```

Allowed inside `ui/`: `.html` `.js` `.mjs` `.map` `.json` `.svg` `.png`
`.jpg`/`.jpeg` `.woff2` `.txt`. **Not** `.css` — and `.woff2` is allowed
*only* under `ui/`, since nothing else in a package has business shipping a
font.

### The iframe boundary — two things that do not cross it

An iframe is a separate document. Two silent regressions follow
(`implementation.md` §2.3), and both are handled:

1. **`next/font` does not cross.** The shell's faces are injected into
   web-ui's document only. The generated stylesheet therefore re-binds
   `--font-geist`, `--font-geist-mono` and `--font-source-serif`. This is not
   cosmetic: `theme.css` composes `--font-sans: var(--font-geist), system-ui,
   …`, and an *undefined* var invalidates the whole declaration, dropping the
   UI to the browser's serif default.
2. **`data-theme` / `data-palette` do not cross.** Without them a plugin
   renders light inside a shell the operator forced dark — a bug that looks
   like the plugin's fault. The host page passes `?theme=&palette=&locale=`
   and the plugin mirrors them onto its own `<html>` before first paint:

```html
<link rel="stylesheet" href="/bot-api/_harness/plugin-ui.css" />
<script>
  (function () {
    var p = new URLSearchParams(window.location.search);
    var t = p.get('theme');
    if (t === 'light' || t === 'dark')
      document.documentElement.setAttribute('data-theme', t);
    var pal = p.get('palette');
    if (pal && /^[a-z]+$/.test(pal))
      document.documentElement.setAttribute('data-palette', pal);
  })();
</script>
```

### Live appearance updates (#1480)

The query string is read once, at load. If the bundle stops there, the host
falls back to changing the `src` on every theme, palette or language switch,
which reloads the frame and loses its state (hash route, form input, scroll
position). A bundle that can apply a change in place opts in over
`postMessage`:

```ts
// After the initial `?theme=&palette=&locale=` were applied:
window.addEventListener('message', (event) => {
  if (event.origin !== window.location.origin) return;
  if (event.source !== window.parent) return;
  const data = event.data as { type?: unknown } | null;
  if (data?.type !== 'idaria:plugin-ui:appearance') return;
  // `theme`, `palette`, `locale` — validate them exactly like the query params.
});
window.parent.postMessage({ type: 'idaria:plugin-ui:ready' }, window.location.origin);
```

From the first `ready` on, the host keeps the frame's `src` and posts
`{ type: 'idaria:plugin-ui:appearance', theme, palette, locale }` on every
change. It also answers every `ready` with the current value, so a bundle
that reloaded itself (and read an outdated query string) catches up. Register
the listener before you post `ready`.

`ready` is a commitment for the frame, not for one document: the host does
not go back to reloading. If the bundle navigates its frame to another
document, that document has to send `ready` too, or it stays in the
appearance it loaded with.

### Appearing in the shell navigation

Use the existing nav contribution API (PR #536) from `activate()`:

```ts
ctx.uiRoutes.registerNav({
  navId: 'main',
  href: `/plugin-ui/${pluginId}`,
  cluster: 'adminCluster',
  label: { en: 'My Plugin', de: 'Mein Plugin' },
});
```

`href` is validated as an in-app single-slash path, so `/plugin-ui/<id>`
resolves and `//evil.example` does not.

---

## Widening the vocabulary

Widen it from what a real ported page needs — never speculatively. Every line
is a promise to plugin authors and a cost in bytes on every plugin UI load.

1. Edit `middleware/assets/plugin-ui/src/plugin-ui.source.css`.
2. `cd middleware && npm run plugin-ui:css`.
3. Commit the regenerated `middleware/assets/plugin-ui/plugin-ui.css`.
4. Update this document.
5. `npm test` — the parity test above proves steps 1-4 actually agree.

**The trap in step 1.** `@source inline()` expands BRACES; a top-level comma is
not a list separator. `@source inline("border,border-{0,2,4}")` asks Tailwind
for a class literally named `border,border-0` and therefore emits **nothing** —
no error, no warning. Three declarations shipped that way in C8 and cost every
ported page its borders, because Tailwind's reset is `border: 0 solid`, so
`class="border border-border"` set a colour on a zero-width edge. Always use
the brace form: `border{,-0,-2,-4}`, `divide-{y,x}`, `transition{,-none,-all}`.

CI regenerates and diffs (`npm run plugin-ui:css:check`, inside the
middleware job), so an edit to the source, the tokens or the bridge that was not
regenerated fails loudly.
