# Tone UI — Blind Review & UX Dispatch (Author-Only)

> **Role Isolation (`MUST`)**: Author reads **this file only**. **NEVER** pre-read [critic.md](/r/tone/guides/critic.md) or [ux-walkthrough.md](/r/tone/guides/ux-walkthrough.md) — those manuals belong strictly to isolated subagents.

## 1. Dispatch Matrix
| Scope | Visual Blind Review | UX Walkthrough |
| :--- | :--- | :--- |
| **New screen / redesign (Path B)** | Isolated reviewer, **New/Redesign Scored** (1–10 + vetoes + 8-item gate) | Parallel if core interactive flows exist |
| **Existing alignment (Path C)** | Isolated reviewer, **Existing-UI Unscored** (respects locked brand) | Optional if workflows changed |
| **Read-only audit (Path D)** | Scored or unscored per user request; deliver & **STOP (zero edits)** | Only if requested |
| **Micro-edit (Path A) / static** | **Skip** — eyeball target + neighbors | **Skip** |

## 2. Handoff Manifest (Give vs. Strictly Withhold)
- **Visual Critic — MUST Give**: Current Light + Dark screenshots (prefer `tone.mjs verify --review-pack` WebP `<=1600px` with viewport labels), `tone.mjs audit` / `https://tonenote.chendahuang.com/packs/tone/tone-inspector.js` summary (with exception notes), original user task, hard constraints, and 1-line anchor goal.
- **Visual Critic — MUST NOT Give**: **Source code, self-justification/defense prose, or prior review scores.**
- **UX Walkthrough — MUST Give**: Live runnable URL, primary viewport, required test credentials/fixtures, and safety bounds.
- **UX Walkthrough — MUST NOT Give**: **Source code, raw `TASK.md`, user scenarios, expected click paths, design rationale, or known bug lists.**

## 3. Dispatch Prompt Templates
- **Visual**: `Read https://tonenote.chendahuang.com/r/tone/guides/critic.md (or cached critic.md). Run [New/Redesign Scored | Existing-UI Unscored] review on the attached screenshots and static summary. Do not edit files; do not demand exhaustive page × language × state matrices when current evidence suffices.`
- **UX**: `Read https://tonenote.chendahuang.com/r/tone/guides/ux-walkthrough.md. Understand the product purely from the live page, pick one core task yourself, execute it end-to-end, and report <= 3 usability blockers.`

## 4. Isolation Proof & Honest Degradation (`MUST`)
- Record the **isolated executor ID** (subagent/session ID or run dir + evidence paths) in delivery notes.
- **No isolated executor ID -> MUST state `未独立评审` / `未完成独立 UX 走查`** (never claim Independent Critic via self-review).
- **No vision access** -> state `未验证实际视觉` and **forbid visual scores**.
- **No live browser** -> downgrade UX to `静态 UX 走查` and **never claim flows passed**.

## 5. Feedback Processing & Anti-Loop Clauses
- **First item is `重做：…`**: Return to the 5-line anchor and rebuild the flagged block's skeleton instead of micro-patching.
- **Preservation Contract**: Fix defects by impact while preserving every `保留：…` choice so edits never flatten strong hierarchy.
- **UX Triage**: Split findings into reproducible product bugs vs. fixture/tool limits vs. guesses; never rebut observed friction with design intent.
- **Incremental Evidence & Refuse Screenshot Creep**: Re-shoot only changed regions/states and note reused shots; **reject** reviewer requests for wider matrices that cite no missing judgment evidence.
- **Stop Infinite Loops**: If feedback oscillates with no visible gain, keep the strongest version, log trade-offs, and stop. After UX fixes, author runs the 4-item functional reality check directly (no mandatory second UX round).
