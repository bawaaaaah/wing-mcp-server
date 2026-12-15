import type { JSX } from "react";

/**
 * A button label that keeps one width while it changes ("Apply" / "Applying…"): every label is laid
 * out in the same grid cell, only the one shown is visible, and only it is read out.
 */
export function StableLabel({ shown, labels }: { shown: string; labels: readonly string[] }): JSX.Element {
  const all = labels.includes(shown) ? labels : [...labels, shown];
  return (
    <span className="stable-label">
      {all.map((label) => (
        <span key={label} className="stable-label__item" aria-hidden={label === shown ? undefined : true}>
          {label}
        </span>
      ))}
    </span>
  );
}
