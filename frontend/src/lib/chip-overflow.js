// Which chips of a scrolling chip area are out of sight. Pure (no JSX / DOM), so node --test can import it.

/**
 * How many chips reach past each edge of the box that scrolls them. Takes DOMRects; a chip shown only in part counts.
 * One pixel of slack: zoom and fractional sizes round the edges.
 */
export function countCutOff(box, chips) {
  return {
    top: chips.filter(chip => chip.top < box.top - 1).length,
    bottom: chips.filter(chip => chip.bottom > box.bottom + 1).length,
    left: chips.filter(chip => chip.left < box.left - 1).length,
    right: chips.filter(chip => chip.right > box.right + 1).length,
  }
}
