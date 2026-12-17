# Tone UI Rules — Color, Contrast & Polarity

> Rules: `TONE-006`, `TONE-011`, `TONE-012`, `TONE-015`, `TONE-016`, `TONE-017`.

## 90 / 9 / 1 Restraint
- **90% Neutral Ground**: `--tone-bg` canvas lifts `--tone-bg-surface` cards (`#fafaf9`/`#ffffff` Light; `#111110`/`#191918` Dark with monotonic dark elevation).
- **9% Monochrome Hierarchy**: `--tone-primary` CTAs and 4-tier WCAG/APCA ink ladder.
- **1% Functional Accent**: Default Pure Ink Monochrome (`obsidian`), or one preset (`/r/tone/themes/{terracotta,cobalt,forest,indigo,crimson}.json`). Never scatter multi-hue gradients or neon glows.

## 4-Tier Ink Discipline
- `--tone-ink`: headings, primary body, active items.
- `--tone-ink-secondary`: **all legible interactive labels** (nav links, tabs, form labels, table headers, pagination).
- `--tone-ink-muted`: counts, timestamps, section metadata only.
- `--tone-ink-faint`: input placeholders and quiet decorative icons only.

## Hard Prohibitions (`MUST NOT`)
- Zero Tailwind default palettes (`bg-white`, `bg-gray-*`, `text-slate-*`, `border-zinc-*`, `text-blue-*`) or hardcoded `#hex`/`rgb()`.
- Zero raw `--tone-neutral-*` steps in product code; zero undeclared `--tone-*` names.
- Zero double-dimming (`opacity-40..80` stacked onto `--tone-ink-muted` / `--tone-ink-faint`).
- **Polarity safety**: Never pair inverting `--tone-ink-on-primary` / `--tone-bevel-primary` with colored fills (`--tone-accent*`, `--tone-danger*`, `--tone-success*`, `--tone-info*`, `--tone-ai*`) — always use `--tone-ink-on-accent` / `--tone-bevel-solid`.
- Bare interactive controls keep `--tone-border-control` (`>= 3.0:1` WCAG 1.4.11).
