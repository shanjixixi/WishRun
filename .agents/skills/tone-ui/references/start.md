# Tone UI (v1.2) — L0 Start Router

> Pure-static Brand House Design System · Base: `https://tonenote.chendahuang.com`

## Anti-Bloat Rule
**NEVER** load 170 KB `tokens.css` or 20–90 KB `docs/<slug>.md`. Pull slim L1/L2 cards (`tokens/core.md`, `api/<slug>.md`, `recipes/*.md`) on demand.

## 5 Immutable Redlines
1. **90/9/1 Radix Sand**: `--tone-bg` ground, `--tone-bg-surface` cards, <=1% accent; zero Tailwind default palettes or `#hex`.
2. **Typography & Copy**: `>=12px` floor, `400/500/600` weights; zero ALL-CAPS eyebrows, `01 ·`, `<p className="text-xs">`, or filler subtitles.
3. **Space Over Borders**: Zero nested card borders; 3-primitive `ToneGlass` strictly on overlays; Apple G² squircles (`--tone-radius-*`).
4. **Real Controls**: Use `Tone*` or `.tone-app` / `.tone-*`; React uses Base UI `render` (zero `@radix-ui/*` / `asChild`).
5. **Physics & A11y**: `.tone-focus`, zero `transition-all`, accelerating `--tone-ease-exit`, IME `isComposing`, WCAG AA & `--tone-ink-on-accent`.

## Task Triage Router (Pick 1 Path)
- **Micro-edit** (named copy/count/spacing/variant): edit directly, eyeball neighbors, optional `audit` — skip 4-Phase & critic.
- **New screen**: 5-line anchor -> `/r/tone/recipes/index.md` + `api/<slug>.md` -> `/r/tone/guides/review-dispatch.md` (small models: `/r/tone/lite.md`).
- **Align existing app**: `/r/tone/guides/align.md` + `/r/tone/guides/workdir.md`.
- **Read-only audit**: `/r/tone/guides/review-dispatch.md` *(report only; zero edits; never pre-read `critic`/`ux-walkthrough`)*.
- **Component internals**: L3 `/r/tone/docs/<slug>.md` + `/packs/tone/DESIGN.md`.

## L1 Lookup Cards
- **GenUI**: `/r/tone/guides/genui.md` (58-comp JSON render, OpenUI/AG-UI/A2UI)
- **Stacks**: `/r/tone/stacks/{react,vue,svelte,html,docs,desktop,native}.md`
- **Intents**: `/r/tone/index/intents.md` · **Index**: `/r/tone/index/{layout,forms,data,feedback,navigation,ai,blocks}.md`
- **Tokens**: `/r/tone/tokens/{core,typography,elevation,motion}.md` (start: `core.md`)
- **Rules**: `/r/tone/rules/{color,typography,layout,copy,motion,a11y}.md`
- **L2 API**: `/r/tone/api/<slug>.md` (~1.8 KB; L3: `/r/tone/docs/<slug>.md`)

## CLI & Inspector
- **Install**: `curl -fsSL https://tonenote.chendahuang.com/skill/install.sh | sh`
- **CLI**: `tone.mjs check-update|start|scan|fix|api|audit --align --receipt|verify --motion|compare`
- **Inspector**: `https://tonenote.chendahuang.com/packs/tone/tone-inspector.js`
