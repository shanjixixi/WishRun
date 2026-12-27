# Chart

Stack: React + esbuild, hand-written CSS (tokens.css + app.css); Node kernel with node:sqlite
Platforms: web (desktop 1280+, phone layout at 860px and below)
Visits: on

## Top tasks
1. Hand a wish to the chief and follow its replies, starting on a topic chat
2. Clear what waits for a decision, starting on the Wish Desk
3. Scan the board and open the card that needs attention, starting on the workbench

## Users and context
One developer running a small AI engineering team. Desktop open all day, often keyboard first; phone in one hand for quick approvals.

## Brand
- Color: moon palette (default); iris, clay, graphite and tide are user choices, each light and dark, from tokens.css
- Type: serif for headings, sans for body, mono for ids and commands
- Keep: ringed-planet mark, planet illustrations, crowned chief, member avatars, pro / con strips on the Wish Desk, amber reserved for "waits for you"
- Style: none

## Accepted
- decorative-pulse: bound to real running, probing and thinking states; honours reduced motion
- glass-everywhere: one floating board summary
- clickable-div on overlay backdrops: every overlay also closes with a button or Esc
- iris accent: the product's own palette, not a template gradient
- serif headings: set in the README brand section

## Off limits
- Bottom navigation selected state: settled in #452
- Board lane order, drawer actions, card status colours: ask the owner first
