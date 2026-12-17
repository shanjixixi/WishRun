# Tone UI — Motion, Physics & Density Tokens

> Auto-extracted from `tokens.css` (compiled from `packages/tokens/src/schema/motion.ts`). UI transitions `<= 250ms`; exits accelerate 30–40% faster via `--tone-ease-exit`; zero `transition-all`.

## Duration, Calibrated Springs & Spatial Navigation
| Token | Value | Usage |
| :--- | :--- | :--- |
| `--tone-dur-instant` | `75ms` | Micro/overlay transition |
| `--tone-dur-press-in` | `90ms` | Asymmetric press feedback |
| `--tone-dur-micro` | `110ms` | Micro/overlay transition |
| `--tone-dur-control` | `160ms` | Micro/overlay transition |
| `--tone-dur-press-out` | `230ms` | Asymmetric press feedback |
| `--tone-dur-surface` | `220ms` | Micro/overlay transition |
| `--tone-dur-sheet` | `300ms` | Micro/overlay transition |
| `--tone-dur-spring-snappy` | `240ms` | Analytical 0.5% spring settle |
| `--tone-dur-spring-fluid` | `260ms` | Analytical 0.5% spring settle |
| `--tone-dur-spring-tactile` | `290ms` | Analytical 0.5% spring settle |
| `--tone-dur-spring-gentle` | `370ms` | Analytical 0.5% spring settle |
| `--tone-dur-page-enter` | `180ms` | Spatial route transition |
| `--tone-dur-page-exit` | `120ms` | Spatial route transition |
| `--tone-page-travel` | `14px` | Spatial route transition |

## Easing & Tactile Press Scales
| Token | Value |
| :--- | :--- |
| `--tone-ease-out` | `cubic-bezier(0.23, 1, 0.32, 1)` |
| `--tone-ease-exit` | `cubic-bezier(0.4, 0, 1, 1)` |
| `--tone-ease-exit-spatial` | `cubic-bezier(0.55, 0, 1, 0.45)` |
| `--tone-ease-dialog-spring` | `cubic-bezier(0.16, 1, 0.3, 1)` |
| `--tone-ease-drawer` | `cubic-bezier(0.32, 0.72, 0, 1)` |
| `--tone-ease-press-release` | `cubic-bezier(0.22, 1.04, 0.36, 1)` |
| `--tone-press-scale` | `0.98` |
| `--tone-press-scale-icon` | `0.95` |
| `--tone-press-scale-card` | `0.99` |

## Three-State Motion & Density
- **Motion modes**: `normal` (full physics) · `reduced` (`prefers-reduced-motion: reduce` -> `0ms` transform + `120ms` opacity only) · `instant` (`data-tone-motion="instant"` -> `0ms`).
- **Density (`[data-tone-density]`)**: `compact` (`--tone-control-h: 30px`) · `default` (`36px`) · `spacious` (`44px`). Set at most one tier per view.
