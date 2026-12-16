// Where the focus goes once a confirmation dialog is answered: back to the control that asked. That
// control is often not focusable at that very moment: disabled while what it started runs ("Revoke",
// "Delete", "Apply port": `disabled={mutation.isPending}`), drawn again as another element, or gone
// (the row it deleted). A plain focus() then fails and the focus falls to <body>, where a keyboard or
// screen-reader user has to start again from the top of the page.
//
// Typed without the DOM library: the server's tests run this under Node with stand-in elements.

/** What is read of an element (an HTMLElement in the browser). */
export interface FocusElement {
  readonly isConnected: boolean;
  readonly tagName: string;
  readonly id: string;
  readonly textContent: string | null;
  readonly parentNode: unknown;
  disabled?: boolean;
  getAttribute(name: string): string | null;
  querySelector?: (selector: string) => unknown;
  hasAttribute(name: string): boolean;
  setAttribute(name: string, value: string): void;
  removeAttribute?: (name: string) => void;
  addEventListener?: (type: "blur", listener: () => void, options?: { once?: boolean }) => void;
  focus(options?: { preventScroll?: boolean }): void;
}

/** What is read of the document. */
export interface FocusDocument {
  readonly activeElement: unknown;
  readonly body: unknown;
  getElementById(id: string): unknown;
  querySelectorAll(selector: string): ArrayLike<unknown>;
  addEventListener?: (type: "focusin", listener: () => void, options?: { capture?: boolean }) => void;
  removeEventListener?: (type: "focusin", listener: () => void, options?: { capture?: boolean }) => void;
}

export interface FocusReturnOptions {
  /** Whether the element focused now is no one's choice (<body>, or the dialog just closed): the focus may be placed. */
  idle?: (active: unknown) => boolean;
  /** setTimeout. */
  schedule?: (run: () => void, ms: number) => unknown;
  now?: () => number;
  /** How long a disabled control is waited for (what it started runs meanwhile). */
  waitMs?: number;
  /** How long a control gone is looked for (drawn again a moment later). */
  lookMs?: number;
  stepMs?: number;
  /** How long the control is watched once it has the focus (disabled only then by what the answer started). */
  settleMs?: number;
}

const HOLDERS = new Set(["SECTION", "FORM", "MAIN", "ARTICLE", "ASIDE", "NAV", "DIALOG", "DETAILS"]);
const HOLDER_ROLES = new Set(["group", "region", "dialog", "form"]);

const asElement = (node: unknown): FocusElement | null =>
  node !== null && typeof node === "object" && typeof (node as FocusElement).tagName === "string" && typeof (node as FocusElement).focus === "function" ? (node as FocusElement) : null;

const unavailable = (element: FocusElement): boolean => element.disabled === true || element.hasAttribute("disabled");

/**
 * Remembers `target` (the control focused when the question was asked) so the focus can go back to
 * it, or to what stands for it, once the dialog is answered: call the returned function then.
 *
 * - focusable: it gets the focus at once;
 * - disabled: the closest section (or group, form) holds the focus meanwhile, and the control gets
 *   it back once enabled again (up to `waitMs`), unless the focus was moved meanwhile;
 * - drawn again (another element with the same id, aria-label, or the same text at the same place
 *   among those of its kind): that one;
 * - gone (a row deleted): the closest section, group or form still there (a <details>: its summary).
 *
 * Nothing is done once the focus is somewhere of someone's choosing (the caller placed it, the
 * operator moved it): only while it is on <body> or the closed dialog (`idle`).
 */
export function rememberFocus(target: unknown, doc: FocusDocument, options: FocusReturnOptions = {}): () => void {
  const element = asElement(target);
  if (!element) {
    return () => undefined;
  }
  const schedule = options.schedule ?? ((run: () => void, ms: number) => setTimeout(run, ms));
  const now = options.now ?? (() => Date.now());
  const idle = options.idle ?? ((active: unknown) => active === null || active === doc.body);
  const stepMs = options.stepMs ?? 50;
  const waitMs = options.waitMs ?? 10_000;
  const lookMs = options.lookMs ?? 500;
  const settleMs = options.settleMs ?? 1_000;
  // How to find it again if it is drawn again: read now, while it is there.
  const tag = element.tagName.toLowerCase();
  const label = element.getAttribute("aria-label");
  const text = element.textContent ?? "";
  const sameKind = (): FocusElement[] => Array.from(doc.querySelectorAll(tag), asElement).filter((e): e is FocusElement => e !== null);
  const sameText = (): FocusElement[] => sameKind().filter((e) => (e.textContent ?? "") === text);
  const textCount = sameText().length;
  const textIndex = sameText().indexOf(element);
  const findAgain = (): FocusElement | null => {
    if (element.isConnected) {
      return element;
    }
    if (element.id) {
      return asElement(doc.getElementById(element.id));
    }
    if (label !== null) {
      return sameKind().find((e) => e.getAttribute("aria-label") === label) ?? null;
    }
    if (textIndex < 0 || text.trim() === "") {
      return null;
    }
    // Drawn again: as many of them as before. One fewer is this one gone (its row deleted), and the
    // one now at its place another row's.
    const drawn = sameText();
    return drawn.length === textCount ? (drawn[textIndex] ?? null) : null;
  };
  // What holds it, read now: once it is gone, its parents may be gone too.
  const holders: FocusElement[] = [];
  for (let node = asElement(element.parentNode); node; node = asElement(node.parentNode)) {
    // A <details> is held by its summary, the control that opens and closes it (focusable as it is).
    if (node.tagName === "DETAILS") {
      holders.push(asElement(node.querySelector?.("summary")) ?? node);
    } else if (HOLDERS.has(node.tagName) || HOLDER_ROLES.has(node.getAttribute("role") ?? "")) {
      holders.push(node);
    }
  }

  /**
   * A section (a group, a form) made focusable from a script for the moment it holds the focus
   * (tabindex -1: never in the Tab order), and named after its heading when it has no name (a
   * screen reader then says where the focus is, not only "section"): both taken back once it loses
   * the focus, so nothing is left on the page (a click in the section would otherwise focus it).
   * Returns what takes them back, once the section no longer has the focus (nothing while it has).
   */
  const lend = (holder: FocusElement): (() => void) => {
    const lent: string[] = [];
    if (!holder.hasAttribute("tabindex")) {
      holder.setAttribute("tabindex", "-1");
      lent.push("tabindex");
    }
    if (!holder.hasAttribute("aria-label") && !holder.hasAttribute("aria-labelledby")) {
      const heading = asElement(holder.querySelector?.("h1, h2, h3, h4, h5, h6"));
      const name = heading?.textContent?.trim() ?? "";
      if (name !== "") {
        holder.setAttribute("aria-label", name);
        lent.push("aria-label");
      }
    }
    if (lent.length === 0 || !holder.removeAttribute) {
      return () => undefined;
    }
    const release = (): void => {
      if (lent.length === 0 || doc.activeElement === holder) {
        return;
      }
      for (const attribute of lent.splice(0)) {
        holder.removeAttribute?.(attribute);
      }
      doc.removeEventListener?.("focusin", release, { capture: true });
    };
    const retake = (): void => {
      // The window (the tab) lost the focus, not the section: Alt-Tab, another tab, a click in the
      // browser's own bar fire a blur too, the section still the document's activeElement. Taken back
      // then, it could no longer hold the focus (Chrome drops it on <body> on the way back): kept
      // until the focus really leaves it.
      if (doc.activeElement === holder) {
        holder.addEventListener?.("blur", retake, { once: true });
        return;
      }
      release();
    };
    holder.addEventListener?.("blur", retake, { once: true });
    // The focus moved on while the window was not focused (the control placed by a step meanwhile):
    // Chrome fires no blur then. Taken back at the next focus anywhere, or by the step that moved it.
    doc.addEventListener?.("focusin", release, { capture: true });
    return release;
  };

  return () => {
    const start = now();
    // Where this put the focus last (the control, or what holds it meanwhile), and when.
    let placed: FocusElement | null = null;
    let placedAt = start;
    // The section lent a tabindex (and a name) while it holds the focus, and what takes them back.
    let lentTo: { holder: FocusElement; release: () => void } | null = null;
    const place = (to: FocusElement): void => {
      if (doc.activeElement !== to) {
        to.focus({ preventScroll: true });
      }
      if (placed !== to) {
        placedAt = now();
      }
      placed = to;
      // Moved on from the section: taken back now, blur or not (none while the window is not focused).
      if (lentTo !== null && lentTo.holder !== to) {
        lentTo.release();
        lentTo = null;
      }
    };
    const hold = (): void => {
      const holder = holders.find((h) => h.isConnected);
      if (!holder) {
        return;
      }
      if (holder.tagName !== "SUMMARY" && lentTo?.holder !== holder) {
        lentTo = { holder, release: lend(holder) };
      }
      place(holder);
    };
    const step = (): void => {
      const active = doc.activeElement;
      // Already back on the control: a modal <dialog>'s close() gives the focus back to what had it
      // before, the control still enabled then. Watched from there as if placed by this: what the
      // answer started may disable it (or remove its row) a moment later, the browser then dropping the
      // focus on <body> (Chrome), or leaving it on the disabled control (Firefox).
      if (placed === null && active === element) {
        placed = element;
        placedAt = now();
      }
      // Somewhere of someone's choosing (the caller, the operator): left there.
      if (!idle(active) && !(placed !== null && active === placed)) {
        return;
      }
      const control = findAgain();
      const waited = now() - start;
      if (control && !unavailable(control)) {
        place(control);
      } else if (control) {
        // Disabled (what it started runs): held near it meanwhile; Firefox leaves the focus on a
        // control disabled while focused, which no key then moves along from.
        hold();
      } else if (waited >= lookMs) {
        // Gone (not drawn again meanwhile): what held it.
        hold();
        return;
      }
      // Watched a little longer once on the control: the re-render of what the answer started may
      // disable it only now (the browser then drops the focus on <body>).
      const settled = placed !== null && placed === control && doc.activeElement === control && now() - placedAt >= settleMs;
      if (!settled && waited < waitMs) {
        schedule(step, stepMs);
      }
    };
    step();
  };
}
