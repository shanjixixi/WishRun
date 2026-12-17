# Tone UI — L0 Lite Floor ("The Golden 15")

> Narrow safe menu for fast or small models. Pick ONLY from these 15 components, 10 tokens, or the `.tone-app` bare-HTML CSS floor. Base: `https://tonenote.chendahuang.com`

## 1. Zero-Effort Bare-HTML CSS Floor (Works Everywhere)
Load `https://tonenote.chendahuang.com/packs/tone/tone.css` and wrap your root in `<div class="tone-app">`.
Bare `h1–h4`, `button`, `input`, `select`, `textarea`, `table`, `dialog` auto-inherit Tone UI surfaces, 400/500/600 weights, `>=12px` floor, focus rings, Light/Dark polarity, and nested-card self-healing.
Layout slot helpers: `.tone-page`, `.tone-stack`, `.tone-section`, `.tone-section-header`, `.tone-settings-group`, `.tone-settings-row`, `.tone-metric-grid`, `.tone-toolbar`, `.tone-empty-state`.

## 2. The 10 Essential Semantic Tokens
| Token | Light | Dark | Role |
| :--- | :--- | :--- | :--- |
| `--tone-bg` | `#fafaf9` | `#111110` | Page canvas |
| `--tone-bg-surface` | `#ffffff` | `#191918` | Elevated card / panel |
| `--tone-bg-subtle` | `#f7f7f5` | `#141413` | Recessed / nested fill |
| `--tone-ink` | `#1a1a17` | `#f0f0ec` | Headings & body copy |
| `--tone-ink-secondary` | `#383733` | `#d2d0c9` | Nav, tabs, form labels |
| `--tone-ink-muted` | `#504f4a` | `#b3b1a9` | Timestamps & counts |
| `--tone-border` | `#e8e8e3` | `#252522` | Quiet hairline divider |
| `--tone-primary` | `#1a1a17` | `#f0f0ec` | Primary monochrome CTA |
| `--tone-accent` | `#1a1a17` | `#eeeeec` | 1% functional accent |
| `--tone-danger` | `#ce2d32` | `#cb3c41` | Destructive / error |

Geometry shortcuts: `--tone-radius-md` (`10px`), `--tone-radius-lg` (`16px`), `--tone-shadow-card`.

## 3. The Golden 15 Components (1-Line Shortest Correct Usage)
Fetch exact props on demand at `/r/tone/api/<slug>.md`. Never invent props or use `@radix-ui/*`.

1. **[`button`](/r/tone/api/button.md)**: `<ToneButton variant="primary" loading={busy}>Save changes</ToneButton>`
2. **[`input`](/r/tone/api/input.md)**: `<ToneInput value={q} onChange={onChange} clearable placeholder="Search" />`
3. **[`field`](/r/tone/api/field.md)**: `<ToneField label="Project name" required error={err}><ToneInput /></ToneField>`
4. **[`select`](/r/tone/api/select.md)**: `<ToneSelect value={role} onValueChange={setRole} options={[{ value: "admin", label: "Admin" }]} />`
5. **[`switch`](/r/tone/api/switch.md)**: `<ToneSwitch checked={on} onCheckedChange={setOn} label="Email alerts" />`
6. **[`checkbox`](/r/tone/api/checkbox.md)**: `<ToneCheckbox checked={ok} onCheckedChange={setOk} label="Require SSO" />`
7. **[`card`](/r/tone/api/card.md)**: `<ToneCard><ToneCardHeader><ToneCardTitle>Billing</ToneCardTitle></ToneCardHeader><ToneCardContent>{body}</ToneCardContent></ToneCard>`
8. **[`badge`](/r/tone/api/badge.md)**: `<ToneBadge tone="success">Active</ToneBadge>`
9. **[`tabs`](/r/tone/api/tabs.md)**: `<ToneTabs items={[{ value: "general", label: "General" }]} value={tab} onChange={setTab} />`
10. **[`dialog`](/r/tone/api/dialog.md)**: `<ToneDialog open={open} onClose={close} title="Invite member" footer={<ToneButton>Send</ToneButton>}>{form}</ToneDialog>`
11. **[`dropdown-menu`](/r/tone/api/dropdown-menu.md)**: `<ToneDropdownMenu trigger={<ToneButton variant="secondary">Actions</ToneButton>} items={[{ id: "edit", label: "Edit", onSelect }]} />`
12. **[`table`](/r/tone/api/table.md)**: `<ToneTable><ToneTableHeader>...</ToneTableHeader><ToneTableBody>...</ToneTableBody></ToneTable>`
13. **[`kpi-card`](/r/tone/api/kpi-card.md)**: `<ToneKpiCard label="Net arbitrage" value="$48,390" delta="+3.17%" />`
14. **[`empty-state`](/r/tone/api/empty-state.md)**: `<ToneEmptyState title="No sites matched" action={<ToneButton>Add site</ToneButton>} />`
15. **[`toaster`](/r/tone/api/toaster.md)**: `<ToneToaster />` + `toneToast.success("Saved")`

## 4. Constrained JSON Option (`@tone-ui/json-render`)
Skip hand-written JSX altogether: output a validated JSON Spec against `https://tonenote.chendahuang.com/r/tone/catalog.json` and render with `npx shadcn@latest add https://tonenote.chendahuang.com/r/tone/json-render.json`.

## 5. Next Steps
- **Copy full screens**: `https://tonenote.chendahuang.com/r/tone/recipes/index.md`
- **Visual check in any browser**: `https://tonenote.chendahuang.com/packs/tone/tone-inspector.js`
