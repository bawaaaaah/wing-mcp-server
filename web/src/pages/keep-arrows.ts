// Lines that do not break beside an arrow: show mode's questions and the Sync now dialog.

/**
 * An arrow kept with what it goes from and to ("A → B", an address changed): a line ended on "→", or began with it.
 * Two long addresses may part after it: neither would fit a phone's line with the other. A device's move
 * ("10.0.0.20 (iPad): A → B") stays with the end of its name: "A → B" alone on a line is nobody's.
 */
export function keepArrows(text: string): string {
  return text
    .replace(/(\S+) → (?=(\S+))/g, (_, from: string, to: string) => `${from}\u00a0→${from.length + to.length > 26 ? " " : "\u00a0"}`)
    .replace(/: (?=[AB]\u00a0→)/g, ":\u00a0");
}
