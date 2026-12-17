# Tone UI Rules — Single-Source Physics, 6 Redlines & Motion Audit

> Rules: `TONE-001`, `TONE-MOT-001`–`TONE-MOT-012`. Token values at `https://tonenote.chendahuang.com/r/tone/tokens/motion.md`.

## 1. Exponential Ease-Out vs. Zero-Velocity Spring (Frame-1 Math)
Compiled from `packages/tokens/src/schema/motion.ts`. **Never** use Motion `visualDuration` (1.2× period drift vs CSS/SwiftUI/Compose):
| Preset | Frame 1 (16ms) | Frame 2 (33ms) | Overshoot | Use |
| :--- | ---: | ---: | ---: | :--- |
| `--tone-ease-out` @ `160ms` | **39.8%** | **69.5%** | `0%` | **Default**: clicks, switches, tabs, collapses |
| `--tone-ease-dialog-spring` @ `200ms` | **41.7%** | **68.2%** | `0%` | **Default**: dialog & popover entrances |
| `snappy` (`240ms`) / `fluid` (`260ms`) | **5.9% / 5.1%** | **19.8% / 17.4%** | `<=0.3%` | Shared-element & interruptible state relays |
| `tactile` (`290ms`) | **6.5%** | **22.3%** | `2.84%` | Velocity-carrying drag/switch/press releases |
| `gentle` (`370ms`) | **3.4%** | **12.1%** | `0.01%` | Calm large stages only — never micro-UI or exits |

- **Exits**: 30–40% faster via accelerating `--tone-ease-exit` (Dialog/Popover/Collapse/Page Exit `120ms`) or `--tone-ease-exit-spatial` (Drawer/Sheet/Toast).
- **Choreography**: Tangible feedback, spatial origin (`<=48px` anchor gap), live-state interruptibility, and cohesive direction per state switch.

## 2. Six Anti-Accident Motion Redlines (`MUST`)
1. **Cross-aspect morph guard (`TONE-MOT-002`)**: Aspect delta `> 25%` -> use `clip-path` (`toneMorphClip`) or uniform scale, never stretchy FLIP.
2. **Zero layout reflow (`TONE-MOT-009`)**: Use `ToneCollapse` (`grid-template-rows: 0fr -> 1fr`), never `height`/`width`/`top`/`left` transitions or `transition-all`.
3. **Zero bare `setTimeout` unmount (`TONE-MOT-005/006/008`)**: End exits on `transitionend` / WAAPI `finished` (`toneExit`) with abort support so 60ms rapid toggle never sticks.
4. **Modal a11y loop (`TONE-MOT-010`)**: `aria-modal` + `Esc` + focus entry + scroll lock + focus return.
5. **True `reduced` & `instant` (`TONE-MOT-004/007`)**: True `0ms` transform + `scale: none` + `120ms` opacity under `prefers-reduced-motion: reduce` (zero `1ms` hacks); true `0ms` under `data-tone-motion="instant"`.
6. **Scroll reveals & marquee (`TONE-MOT-003`)**: Pre-hide offscreen reveals before first paint (never flash visible content back to transparent).

## 3. Spatial Navigation & Runtime Verification
- Anchor `.tone-vt-persist-header` / `.tone-vt-persist-sidebar`; transition only `.tone-vt-main` (`sibling`: `180ms/0px`; `forward`/`back`: `180ms/120ms/14px`; `none`: `0ms`).
- Verify real motion via `tone.mjs verify <url> --motion` (checks `TONE-MOT-001`–`012` across `normal` / `reduced` / `instant`).
