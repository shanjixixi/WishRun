# Tone UI Rules — Layout, Geometry, Glass & Above-the-Fold Discipline

> Rules: `TONE-007`, `TONE-018`, `TONE-020`, `TONE-021`, `TONE-022`, `TONE-023`, `TONE-024`. Token values at `https://tonenote.chendahuang.com/r/tone/tokens/elevation.md`.

## Above-the-Fold Task Discipline
- **Product Workspaces (Tools / Admin / Lists)**: The first viewport (`1440×900`) **MUST** show the first row of real content or workspace directly. Compress title, scope, status, and global filters into a compact header bar; **never** burn first-screen space on marketing slogans or paragraphs explaining what the page does. Show each metric once so summary totals reconcile with line items; place secondary record details in a `ToneSheet` or detail pane instead of stacking mini-cards.
- **Brand / Persuasion Pages**: Pick the hero skeleton before writing copy (avoid reflexive 50/50 left-text / right-box splits); keep title, real product slice (`input -> artifact`), and single primary CTA interlocked above the fold.

## Space Over Nested Borders (`MUST NOT` Wireframe Nesting)
- Separate sections with whitespace, typographic weight, and soft tonal fills (`--tone-bg-subtle` vs `--tone-bg-surface`).
- **NEVER** stack bordered cards inside bordered frames inside bordered toolbars. Inside `.tone-app`, nested `.tone-card .tone-card` auto-heals to borderless `--tone-bg-subtle`.

## Concentric Apple G² Squircle Geometry & Overlay-Only Glass
- Rectangular cards (`16px` `--tone-radius-lg`), inputs (`10px` `--tone-radius-md`), and overlays (`22px` `--tone-radius-xl`) use `--tone-corner-shape: superellipse(1.75)`; nested radii obey `R_inner = max(2px, R_outer - pad)`; pills/avatars stay true `round`.
- Keep layout cards, sidebars, tables, and forms opaque neutral (`--tone-bg-surface`); reserve 3-primitive `ToneGlass` strictly for overlays (`.tone-glass-bar`, `.tone-glass-floating`, `.tone-glass-pill-active`).

## Density, Z-Index, Scrollbars & CSS Floor
- At most one `[data-tone-density="compact"|"default"|"spacious"]` per view; use `--tone-z-base..tooltip` (`0..80`, never `z-[9999]`).
- Hide navigation rail scrollbars with `.tone-no-scrollbar`; style content scroll wells with `.tone-scrollbar` or `<ToneScrollArea>`.
- For rapid floor alignment, wrap root in `.tone-app` with `.tone-page`, `.tone-stack`, `.tone-settings-group`, `.tone-metric-grid`.
