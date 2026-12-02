# Tenderbox page: design direction (Dec 2)

## References (Framer Marketplace, live previews)
- **Tinycrew** (AI category): https://www.framer.com/marketplace/templates/tinycrew/ · preview https://tinycrew.framer.website/
  - very large display headline (104px, weight 400, tracking −4.5%) on warm paper `#f4f2ee`
  - numbered mono section labels ("01 · Meet the crew", 12px JetBrains Mono at 62% ink)
  - two-column section heads: a big headline on the left, a short note on the right
  - pill buttons (999px radius, 14×22 padding)
  - one dark stats band with three big numbers
  - step cards in a row
- **Dreelio** (Software category): https://www.framer.com/marketplace/templates/dreelio/ · preview https://dreelio.framer.website/
  - the hero sits on a soft sky-blue field (`rgb(156,193,231)`), with the product frame rising out of it
  - 76px headline at weight 600, tracking −3%, pill buttons

## What we take (principles, not their look)
- The headline does the work: one big, tight display line that says what the page does.
- The product is the hero. The Tender House stage rises out of a sky that matches its own painted sky.
- Rhythm: mono section numbers, a two-column section head, generous spacing (120px between sections).
- One dark band of real numbers, read from the chain state, never made up.

## Our own identity: "The Tender House"
The art is an art-deco building in deep green and brass, so the page borrows from it, not from the references:
- **Type:** Federo (a 1920s art-deco sans, one weight) for headlines and the wordmark, IBM Plex Sans for text, IBM Plex Mono for labels and hashes. Swapped from Fraunces + Geist on Dec 2 after the user said they read as AI defaults; no italics.
- **Colour:** paper `#f5f1e8`, ink `#15201b`, deco green `#1d4d3c`, brass `#c39a45` / brass-soft `#f1e4c2`, sky `#bfdff6`. The seal colour (indigo `#3f3fb0`) is kept for anything sealed or checked on chain, and red for refusals.
- **Key words:** shown in deco green, no highlighter or italic.
- **Cards:** the cast shows full-body characters standing on a tinted floor, like the booths in the building.

## Navigation
Links sit inline from 760px up; below that a Menu button opens a drop-down panel with the same links plus Run a tender and GitHub.
