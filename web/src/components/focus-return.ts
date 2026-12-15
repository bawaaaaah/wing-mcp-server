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
  hasAttribute(name: string): boolean;
  setAttribute(name: string, value: string): void;
  focus(options?: { preventScroll?: boolean }): void;
}

/** What is read of the document. */
export interface FocusDocument {
  readonly activeElement: unknown;
  readonly body: unknown;
  getElementById(id: string): unknown;
  querySelectorAll(selector: string): ArrayLike<unknown>;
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
}

const HOLDERS = new Set(["SECTION", "FORM", "MAIN", "ARTICLE", "ASIDE", "NAV", "DIALOG"]);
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
 * - gone (a row deleted): the closest section, group or form still there.
 *
 * Nothing is done once the focus is somewhere of someone's choosing (the caller placed it, the
 * operator moved it): only while it is on <body> or the closed dialog (`idle`).
 */
export function rememberFocus(target: unknown, doc: FocusDocument, options: FocusReturnOptions = {}): () => void {
  const element = asElement(target);
  if (!element) return () => undefined;
  const schedule = options.schedule ?? ((run: () => void, ms: number) => setTimeout(run, ms));
  const now = options.now ?? (() => Date.now());
  const idle = options.idle ?? ((active: unknown) => active === null || active === doc.body);
  const stepMs = options.stepMs ?? 50;
  // How to find it again if it is drawn again: read now, while it is there.
  const tag = element.tagName.toLowerCase();
  const label = element.getAttribute("aria-label");
  const text = element.textContent ?? "";
  const sameKind = (): FocusElement[] => Array.from(doc.querySelectorAll(tag), asElement).filter((e): e is FocusElement => e !== null);
  const textIndex = sameKind()
    .filter((e) => (e.textContent ?? "") === text)
    .indexOf(element);
  const findAgain = (): FocusElement | null => {
    if (element.isConnected) return element;
    if (element.id) return asElement(doc.getElementById(element.id));
    if (label !== null) return sameKind().find((e) => e.getAttribute("aria-label") === label) ?? null;
    if (textIndex < 0 || text.trim() === "") return null;
    return sameKind().filter((e) => (e.textContent ?? "") === text)[textIndex] ?? null;
  };
  // What holds it, read now: once it is gone, its parents may be gone too.
  const holders: FocusElement[] = [];
  for (let node = asElement(element.parentNode); node; node = asElement(node.parentNode)) {
    if (HOLDERS.has(node.tagName) || HOLDER_ROLES.has(node.getAttribute("role") ?? "")) holders.push(node);
  }

  return () => {
    const start = now();
    let placeholder: FocusElement | null = null;
    // Whether the focus may still be placed: nobody chose where it is (or it is on our placeholder).
    const free = (): boolean => idle(doc.activeElement) || (placeholder !== null && doc.activeElement === placeholder);
    const hold = (): void => {
      const holder = holders.find((h) => h.isConnected);
      if (!holder) return;
      placeholder = holder;
      if (doc.activeElement === holder) return;
      // A section is not focusable by itself: from a script only (tabindex -1), not in the Tab order.
      if (!holder.hasAttribute("tabindex")) holder.setAttribute("tabindex", "-1");
      holder.focus({ preventScroll: true });
    };
    const step = (): void => {
      if (!free()) return;
      const control = findAgain();
      const waited = now() - start;
      if (control && !unavailable(control)) {
        control.focus({ preventScroll: true });
        if (doc.activeElement === control) return;
      }
      if (!control && waited >= (options.lookMs ?? 500)) {
        hold();
        return;
      }
      // Disabled for now (or not drawn yet): held near it, and looked at again.
      if (control) hold();
      if (waited < (options.waitMs ?? 10_000)) schedule(step, stepMs);
    };
    step();
  };
}
