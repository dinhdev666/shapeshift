# Aurora Command Deck redesign

## Intent

ShapeShift's popup and Options page should read as one premium instrument,
not a settings form wearing glass paint. The previous pass kept the old
information architecture (stacked cards in the popup, a sidebar of tabs in
Options) and only restyled it. This pass rebuilds the brand mark and both
surfaces around one idea: a frosted glass command deck lit by a slow aurora,
with a focused "protection core" as the single subject of every view.

## Direction

Aurora Command Deck (chosen over Light Prism Studio and Monolith Glass).

- Deep smoked glass over an aurora field: teal -> blue -> violet, used
  sparingly for light, focus and state, never as flat fills.
- Layered refraction: a bright 1px top edge on every pane, soft inner
  highlights, large but not bubbly radii, real backdrop blur on every glass
  surface.
- Type is calm and technical: Inter for prose, JetBrains Mono for numbers
  and labels. Nothing uppercase-loud except micro labels.
- Light theme is a frosted daylight palette, not an inverted dark theme;
  both themes share geometry, only light and ink change.

## Brand mark - Offset Prism

Two rounded glass panes rotated 45 degrees, displaced along the diagonal:
the upper-left pane is an open frame with a faint fill, the lower-right pane
is a solid frosted fill, and a bright core sits where they overlap. It reads
as one diamond shifting into the next along a diagonal - the "shift" - and
mirrors the glass philosophy of the product. Ramp: #5eead4 -> #60a5fa ->
#a78bfa. Geometry lives only in `scripts/lib/brand-spec.ts`; icons, logo,
lockup and both inline headers are generated from or checked against it.

## Theme controls

- Popup: one icon button in the top bar. Each click cycles
  system -> light -> dark -> system. The glyph swaps (half-filled circle for
  system, sun for light, moon for dark) and the title/aria-label announce the
  current and next state. No select element.
- Options: the control moves out of the sidebar into the top bar as a
  three-state glass segmented control (Auto / Light / Dark) with glyphs.
  Since the sidebar itself is removed, the control sits beside the save
  actions, where appearance actions belong.
- Both share `ui/theme.ts`. The preference is still `ss_theme` in
  extension-page localStorage; system follows `prefers-color-scheme` live
  and across tabs.

## Popup - protection core

380 x 600, no scrolling in the default state.

- Top bar: brand mark + name, theme icon button, refresh-identity and
  settings buttons.
- Core: a large circular glass dial with an aurora progress ring and a
  centred coverage score, with status pill and headline beside it. The
  current-origin row becomes a glass chip inside the core card.
- Surfaces: a two-column grid of compact glass cells with state labels and
  glyphs.
- Rotation and diagnostics stay as slim glass strips below.

## Options - command deck

- No sidebar. A floating, blurred top bar spans the page: brand lockup on
  the left, pill navigation (Overview, Surfaces, Network, Identity, Sites,
  Advanced, About) in the centre, theme segmented control and save actions
  on the right.
- Below, a centred content column with a section header (title + subtitle +
  filter) and the existing panels rebuilt as glass sheets with aurora edge
  light. Sticky save bar is no longer needed; actions live in the top bar
  and a slim status line sits under it.
- Every existing id, data attribute and class contract the controller and
  tests rely on is preserved; classes are renamed only alongside the tests
  that reference them.

## Non-goals

- No change to storage keys, request/response contracts, or feature set.
- No network fonts or images.
- No framework, build step, or dependency added.

## Constraints

- WCAG AA contrast in both themes; focus-visible on every control.
- `prefers-reduced-motion` respected; no animation on layout properties.
- Popup 380x600 fits without scroll.
- All existing unit, gate, a11y and e2e tests must pass.
