# Tone UI — Core 15 Semantic Tokens

> Load these 15 tokens first; never dump 170 KB `tokens.css` into context.

| Token | Light | Dark | Use |
| :--- | :--- | :--- | :--- |
| `--tone-bg` | `#fafaf9` | `#111110` | Page canvas (90%) |
| `--tone-bg-surface` | `#ffffff` | `#191918` | Floating card / panel |
| `--tone-bg-subtle` | `#f7f7f5` | `#141413` | Recessed / nested fill |
| `--tone-ink` | `#1a1a17` | `#f0f0ec` | Headings & body text |
| `--tone-ink-secondary` | `#383733` | `#d2d0c9` | Nav, tabs, form labels |
| `--tone-ink-muted` | `#504f4a` | `#b3b1a9` | Timestamps, counts |
| `--tone-ink-faint` | `#63625d` | `#929088` | Placeholders, quiet icons |
| `--tone-border` | `#e8e8e3` | `#252522` | Quiet hairline divider |
| `--tone-border-control` | `#8a8881` | `#6e6c65` | Control border (>=3:1) |
| `--tone-primary` | `#1a1a17` | `#f0f0ec` | Primary monochrome CTA |
| `--tone-ink-on-primary` | `#fdfdfc` | `#111110` | Text on --tone-primary |
| `--tone-accent` | `#1a1a17` | `#eeeeec` | 1% functional accent |
| `--tone-ink-on-accent` | `#fdfdfc` | `#111110` | Text on colored fills |
| `--tone-danger` | `#ce2d32` | `#cb3c41` | Error / destructive |
| `--tone-radius-lg` | `16px` | `Same` | Card corner (squircle) |

Shadow: `--tone-shadow-card`, `--tone-shadow-focus`. Never pair `--tone-ink-on-primary` with colored fills.
More: `/r/tone/tokens/{typography,elevation,motion}.md`
