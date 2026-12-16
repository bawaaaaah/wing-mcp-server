// Mounts a dashboard component for real (react-dom/client, effects and state included) on a small
// stand-in for the DOM: no DOM library is installed, and render-dashboard.ts (static markup) cannot
// show what a component does over time (a remount, a dialog answered, an effect's subscription).
//
// The stand-in has what React and the dashboard's dialogs touch: elements, text, attributes, focus,
// <dialog>'s showModal/close, click events (bubbling to the listeners React puts on the root), and
// querySelector for a class name or a tag. The globals it needs (window, document,
// requestAnimationFrame) are set while something is mounted and put back by unmount().
//
// Focus as a browser has it (what focus-return.ts depends on): focus() does nothing on an element
// that cannot take it (a <section> without tabindex, a disabled button, one in a closed dialog);
// close() gives the focus back to what had it before showModal(); a focused element removed leaves
// the focus on <body> at once, one disabled keeps it until the next frame (Chrome's focus fixup; never
// in Firefox: `focusFixup`); requestAnimationFrame runs at a frame (16 ms), not as a setTimeout(0).

import { loadDashboard } from "./render-dashboard.js";

type Listener = (event: FakeEvent) => void;

export interface FakeEvent {
  type: string;
  target: FakeNode;
  currentTarget: FakeNode | null;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented: boolean;
  timeStamp: number;
  eventPhase: number;
  isTrusted: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation?(): void;
  propagationStopped: boolean;
}

export class FakeNode {
  childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  nodeType = 1;
  nodeValue: string | null = null;
  private readonly listeners = new Map<string, { fn: Listener; capture: boolean; once: boolean }[]>();
  constructor(public ownerDocument: FakeDocument | null) {}

  appendChild<T extends FakeNode>(child: T): T {
    child.parentNode?.removeChild(child);
    this.childNodes.push(child);
    child.parentNode = this;
    return child;
  }
  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    child.parentNode?.removeChild(child);
    const at = ref ? this.childNodes.indexOf(ref) : -1;
    this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    const at = this.childNodes.indexOf(child);
    if (at >= 0) {
      this.childNodes.splice(at, 1);
    }
    child.parentNode = null;
    // The focused element removed with it: the focus fixup at the next frame (<body> at once meanwhile).
    const doc = this.ownerDocument;
    if (doc instanceof FakeDocument && doc.focused && child.contains(doc.focused)) {
      doc.frameSoon();
    }
    return child;
  }
  /** Whether `other` is this node or inside it. */
  contains(other: unknown): boolean {
    for (let node = other as FakeNode | null; node; node = node.parentNode) {
      if (node === this) {
        return true;
      }
    }
    return false;
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): FakeNode | null {
    return this.childNodes.at(-1) ?? null;
  }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  /** This node and its parents, up to the root. */
  ancestry(): FakeNode[] {
    const chain: FakeNode[] = [this];
    for (let node = this.parentNode; node; node = node.parentNode) {
      chain.push(node);
    }
    return chain;
  }
  get isConnected(): boolean {
    return this.ancestry().at(-1) === this.ownerDocument;
  }
  get textContent(): string {
    return this.nodeValue ?? this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(value: string | null) {
    if (this.nodeType !== 1 && this.nodeType !== 9) {
      this.nodeValue = value;
      return;
    }
    for (const child of this.childNodes) {
      child.parentNode = null;
    }
    this.childNodes = [];
    if (value) {
      this.appendChild((this.ownerDocument as FakeDocument).createTextNode(value));
    }
  }
  get data(): string | null {
    return this.nodeValue;
  }
  set data(value: string | null) {
    this.nodeValue = value;
  }
  addEventListener(type: string, fn: Listener, options?: boolean | { capture?: boolean; once?: boolean }): void {
    const capture = typeof options === "boolean" ? options : options?.capture === true;
    const once = typeof options === "object" && options.once === true;
    const list = this.listeners.get(type) ?? [];
    // The same listener for the same phase is added once, as the platform does.
    if (list.some((entry) => entry.fn === fn && entry.capture === capture)) {
      return;
    }
    list.push({ fn, capture, once });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: Listener): void {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((entry) => entry.fn !== fn),
    );
  }
  /** Capture then bubble along the parent chain, as the platform does (no shadow roots). */
  dispatchEvent(event: FakeEvent): boolean {
    const path = this.ancestry();
    for (const [phase, nodes] of [
      [true, [...path].reverse()],
      [false, event.bubbles ? path : [this]],
    ] as const) {
      for (const node of nodes) {
        event.currentTarget = node;
        // The listeners as they were when the event reached this node (one added meanwhile waits for
        // the next event, one removed meanwhile is not run); a `once` one removed before it runs.
        for (const entry of [...(node.listeners.get(event.type) ?? [])]) {
          if (entry.capture !== phase || !(node.listeners.get(event.type) ?? []).includes(entry)) {
            continue;
          }
          if (entry.once) {
            node.listeners.set(event.type, (node.listeners.get(event.type) ?? []).filter((other) => other !== entry));
          }
          entry.fn(event);
        }
        if (event.propagationStopped) {
          return !event.defaultPrevented;
        }
      }
    }
    return !event.defaultPrevented;
  }
}

/** What a style declaration does beyond its properties: custom properties (--sync-bar-h) set and removed. */
const STYLE_METHODS = {
  setProperty(this: Record<string, string>, name: string, value: string): void {
    this[name] = value;
  },
  removeProperty(this: Record<string, string>, name: string): void {
    delete this[name];
  },
};

export class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly nodeName: string;
  readonly namespaceURI = "http://www.w3.org/1999/xhtml";
  attributes = new Map<string, string>();
  /** Inline styles, and the custom properties set on it (style.setProperty). */
  style: Record<string, string> & { setProperty(name: string, value: string): void; removeProperty(name: string): void } = Object.assign(Object.create(STYLE_METHODS) as object, {}) as FakeElement["style"];
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  private ownValue = "";
  checked = false;
  selected = false;
  defaultSelected = false;
  /** <dialog> */
  open = false;
  /** <dialog>: what had the focus when it was shown (close() gives it back). */
  private returnFocus: FakeElement | null = null;
  constructor(doc: FakeDocument, tag: string) {
    super(doc);
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
  }
  setAttribute(name: string, value: unknown): void {
    this.attributes.set(name, String(value));
    // A focused control disabled: the focus fixup comes at the next frame.
    if (name === "disabled") {
      (this.ownerDocument as FakeDocument).frameSoon();
    }
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  getAttributeNames(): string[] {
    return [...this.attributes.keys()];
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
  }
  /** The tabindex attribute; without one, 0 for what takes the focus by itself, else -1. */
  get tabIndex(): number {
    const own = this.getAttribute("tabindex");
    if (own !== null && own.trim() !== "" && Number.isFinite(Number(own))) {
      return Math.trunc(Number(own));
    }
    return NATIVELY_FOCUSABLE.has(this.tagName) || (this.tagName === "A" && this.hasAttribute("href")) ? 0 : -1;
  }
  set tabIndex(value: number) {
    this.setAttribute("tabindex", String(value));
  }
  /** Whether focus() would take: connected, enabled, not in a closed dialog, focusable by its kind or a tabindex. */
  get focusable(): boolean {
    if (!this.isConnected || this.disabled) {
      return false;
    }
    if (this.ancestry().some((node) => node instanceof FakeElement && node.tagName === "DIALOG" && !node.open)) {
      return false;
    }
    return this.hasAttribute("tabindex") || NATIVELY_FOCUSABLE.has(this.tagName) || (this.tagName === "A" && this.hasAttribute("href"));
  }
  /** An <option>'s value is its text when it has no value attribute; a <select>'s, its selected option's. */
  get value(): string {
    if (this.tagName === "OPTION") {
      return this.getAttribute("value") ?? this.textContent;
    }
    if (this.tagName === "SELECT") {
      return (this.options.find((option) => option.selected) ?? this.options[0])?.value ?? "";
    }
    return this.ownValue;
  }
  set value(next: string) {
    if (this.tagName === "SELECT") {
      for (const option of this.options) {
        option.selected = option.value === next;
      }
      return;
    }
    this.ownValue = String(next);
  }
  /** An <input>'s type: "text" unless set. */
  get type(): string {
    return this.getAttribute("type") ?? (this.tagName === "INPUT" ? "text" : this.tagName === "BUTTON" ? "submit" : "");
  }
  set type(next: string) {
    this.setAttribute("type", next);
  }
  get options(): FakeElement[] {
    return this.querySelectorAll("option");
  }
  get id(): string {
    return this.getAttribute("id") ?? "";
  }
  get className(): string {
    return this.getAttribute("class") ?? "";
  }
  get disabled(): boolean {
    return this.hasAttribute("disabled");
  }
  set disabled(value: boolean) {
    if (value) {
      this.setAttribute("disabled", "");
    } else {
      this.removeAttribute("disabled");
    }
  }
  focus(): void {
    if (!this.focusable) {
      return;
    }
    (this.ownerDocument as FakeDocument).moveFocus(this);
  }
  blur(): void {
    const doc = this.ownerDocument as FakeDocument;
    if (doc.focused === this) {
      doc.moveFocus(null);
    }
  }
  /** No layout here: every box is empty, at the origin. */
  getBoundingClientRect(): { x: number; y: number; top: number; left: number; right: number; bottom: number; width: number; height: number } {
    return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  closest(selector: string): FakeElement | null {
    return (this.ancestry().find((node) => node instanceof FakeElement && matches(node, selector)) as FakeElement | undefined) ?? null;
  }
  showModal(): void {
    this.open = true;
    this.returnFocus = (this.ownerDocument as FakeDocument).focused;
  }
  /** Closed: the focus goes back to what had it before showModal(), if it can still take it. */
  close(): void {
    if (!this.open) {
      return;
    }
    this.open = false;
    const doc = this.ownerDocument as FakeDocument;
    const back = this.returnFocus;
    this.returnFocus = null;
    if (back && (doc.focused === null || this.contains(doc.focused))) {
      back.focus();
    }
    doc.frameSoon();
  }
  click(): void {
    if (this.disabled) {
      return;
    }
    this.dispatchEvent(fakeEvent("click", this));
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = [];
    const walk = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (matches(child, selector)) {
            found.push(child);
          }
          walk(child);
        }
      }
    };
    walk(this);
    return found;
  }
}

/** What takes the focus without a tabindex (an <a> with an href too). */
const NATIVELY_FOCUSABLE = new Set(["BUTTON", "INPUT", "SELECT", "TEXTAREA", "SUMMARY", "IFRAME"]);

/** "*", ".class", "tag", "tag.class", '[name="value"]', or several of those separated by commas. */
function matches(element: FakeElement, selector: string): boolean {
  return selector.split(",").some((part) => {
    const attribute = /^\[([\w-]+)="([^"]*)"\]$/.exec(part.trim());
    if (attribute) {
      return element.getAttribute(attribute[1] ?? "") === attribute[2];
    }
    const [tag, ...classes] = part.trim().split(".");
    if (tag && tag !== "*" && element.tagName !== tag.toUpperCase()) {
      return false;
    }
    const own = element.className.split(/\s+/);
    return classes.every((name) => own.includes(name));
  });
}

export class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement;
  readonly body: FakeElement;
  focused: FakeElement | null = null;
  /** Whether the window (the tab) has the focus: while it has not (windowBlur), a focus moved fires no blur (Chrome). */
  windowFocused = true;
  /**
   * When a focused element that can no longer take the focus loses it: "chrome", at the next frame
   * (the focus fixup); "firefox", a disabled one keeps it (removed or hidden, it is lost all the same).
   */
  focusFixup: "chrome" | "firefox" = "chrome";
  private frameCallbacks = new Map<number, () => void>();
  private lastFrameId = 0;
  private frameTimer: ReturnType<typeof setTimeout> | null = null;
  /** What react-dom looks for to know the browser fires input events. */
  oninput = null;
  constructor() {
    super(null);
    this.ownerDocument = this;
    this.nodeType = 9;
    this.documentElement = new FakeElement(this, "html");
    this.body = new FakeElement(this, "body");
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(this, tag);
  }
  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(this, tag);
  }
  createTextNode(text: string): FakeNode {
    const node = new FakeNode(this);
    node.nodeType = 3;
    node.nodeValue = text;
    return node;
  }
  createComment(text: string): FakeNode {
    const node = this.createTextNode(text);
    node.nodeType = 8;
    return node;
  }
  /** The focused element: <body> once it is removed; a disabled one is still it until the next frame (frame()). */
  get activeElement(): FakeElement {
    return this.focused?.isConnected ? this.focused : this.body;
  }
  /** The focus moved to `to` (null: <body>): the element that had it gets a blur event (not bubbling). */
  moveFocus(to: FakeElement | null): void {
    const from = this.focused;
    if (from === to) {
      return;
    }
    this.focused = to;
    if (from && this.windowFocused) {
      from.dispatchEvent({ ...fakeEvent("blur", from), bubbles: false });
    }
  }
  /**
   * The window (the tab) lost the focus: Alt-Tab, another tab. The focused element gets a blur event
   * as the browser fires it, yet stays the document's activeElement (it has the focus again once the
   * window has).
   */
  windowBlur(): void {
    this.windowFocused = false;
    const focused = this.focused;
    if (focused?.isConnected) {
      focused.dispatchEvent({ ...fakeEvent("blur", focused), bubbles: false });
    }
  }
  /** The window has the focus again (back from Alt-Tab): the focused element gets a focus event, as in the browser. */
  windowFocus(): void {
    this.windowFocused = true;
    const focused = this.focused;
    if (focused?.isConnected) {
      focused.dispatchEvent({ ...fakeEvent("focus", focused), bubbles: false });
      focused.dispatchEvent(fakeEvent("focusin", focused));
    }
  }
  /** requestAnimationFrame: `run` at the next frame. */
  requestFrame(run: () => void): number {
    this.lastFrameId += 1;
    this.frameCallbacks.set(this.lastFrameId, run);
    this.frameSoon();
    return this.lastFrameId;
  }
  /** cancelAnimationFrame. */
  cancelFrame(id: number): void {
    this.frameCallbacks.delete(id);
  }
  /** A frame within 16 ms (one already due is not pushed back). */
  frameSoon(): void {
    if (this.frameTimer === null) {
      this.frameTimer = setTimeout(() => this.frame(), 16);
    }
  }
  /** A frame: the animation frame callbacks, then the focus fixup (the focused element that can no longer take the focus loses it). */
  frame(): void {
    this.frameTimer = null;
    const callbacks = [...this.frameCallbacks.values()];
    this.frameCallbacks = new Map();
    for (const run of callbacks) {
      run();
    }
    const focused = this.focused;
    if (focused && !focused.focusable && !(this.focusFixup === "firefox" && focused.isConnected && focused.disabled)) {
      this.moveFocus(null);
    }
  }
  getElementById(id: string): FakeElement | null {
    return this.body.querySelectorAll("*").find((element) => element.id === id) ?? null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    return this.body.querySelectorAll(selector);
  }
  querySelector(selector: string): FakeElement | null {
    return this.body.querySelector(selector);
  }
}

export function fakeEvent(type: string, target: FakeNode): FakeEvent {
  const event: FakeEvent = {
    type,
    target,
    currentTarget: null,
    bubbles: true,
    cancelable: true,
    defaultPrevented: false,
    timeStamp: Date.now(),
    eventPhase: 0,
    isTrusted: true,
    propagationStopped: false,
    preventDefault() {
      event.defaultPrevented = true;
    },
    stopPropagation() {
      event.propagationStopped = true;
    },
  };
  return event;
}

interface ReactLike {
  createElement: (type: unknown, props: object | null, ...children: unknown[]) => unknown;
  act: (work: () => unknown) => Promise<void>;
}
interface Root {
  render: (node: unknown) => void;
  unmount: () => void;
}

export interface Mounted {
  doc: FakeDocument;
  container: FakeElement;
  /** Renders `node` in place of what is mounted (the same root: React keeps what it can). */
  render(node: unknown): Promise<void>;
  /** Runs `work` (a store change, a click) and lets React finish what it causes. */
  act(work: () => unknown): Promise<void>;
  /** Every element whose text is `text` exactly (buttons by their label). */
  byText(text: string): FakeElement[];
  /** The first element with this aria-label. */
  byLabel(label: string): FakeElement | null;
  /** Types `text` into a field (its value, then an input event; a select: a change event). */
  type(field: FakeElement, text: string): Promise<void>;
  /** Leaves a field (focusout, which React's onBlur listens to). */
  leave(field: FakeElement): Promise<void>;
  /** Clicks, then lets React and the answers in flight finish (`ms`). */
  click(element: FakeElement, ms?: number): Promise<void>;
  unmount(): Promise<void>;
}

const load = <T>(...segments: string[]): Promise<T> => import(segments.join("/")) as Promise<T>;

/** Mounts `node` (made with the returned React's createElement) in a fresh stand-in document. */
export async function mountDashboard(build: (React: ReactLike) => unknown): Promise<Mounted & { React: ReactLike }> {
  await loadDashboard("auth/token-store.js");
  const React = await load<ReactLike>("react");
  const host = globalThis as Record<string, unknown>;
  const saved = new Map(["window", "document", "HTMLIFrameElement", "HTMLElement", "HTMLInputElement", "Node", "CSS", "ResizeObserver", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"].map((key) => [key, Object.getOwnPropertyDescriptor(host, key)]));
  const doc = new FakeDocument();
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  Object.assign(host, {
    window: globalThis,
    document: doc,
    HTMLIFrameElement: class {},
    HTMLElement: FakeElement,
    // No input of its own kind here: an `instanceof HTMLInputElement` is told by the tag.
    HTMLInputElement: class {
      static [Symbol.hasInstance](value: unknown): boolean {
        return value instanceof FakeElement && value.tagName === "INPUT";
      }
    },
    Node: FakeNode,
    // No layout: a size observed never changes.
    ResizeObserver: class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
    CSS: { escape: (text: string) => text.replace(/["\\]/g, "\\$&") },
    requestAnimationFrame: (run: () => void) => doc.requestFrame(run),
    cancelAnimationFrame: (id: number) => doc.cancelFrame(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  // Loaded once the stand-ins are there: react-dom reads at load whether it runs in a browser (and
  // which events it has), and would otherwise fall back on old browsers' ways of seeing typing.
  const { createRoot } = await load<{ createRoot: (container: unknown) => Root }>("react-dom", "client");
  const root = createRoot(container);
  const act = (work: () => unknown) => React.act(async () => void (await work()));
  await act(() => root.render(build(React)));
  return {
    React,
    doc,
    container,
    act,
    render: (node) => act(() => root.render(node)),
    byText: (text) => doc.body.querySelectorAll("*").filter((element) => element.textContent === text),
    byLabel: (label) => doc.body.querySelectorAll("*").find((element) => element.getAttribute("aria-label") === label) ?? null,
    type: (field, text) =>
      act(() => {
        // Past React's own setter on the field (its value tracker), as a person typing is.
        Object.getOwnPropertyDescriptor(FakeElement.prototype, "value")?.set?.call(field, text);
        field.dispatchEvent(fakeEvent(field.tagName === "SELECT" ? "change" : "input", field));
      }),
    leave: (field) =>
      act(() => {
        const event = fakeEvent("focusout", field);
        field.dispatchEvent(event);
      }),
    click: (element, ms = 20) =>
      act(async () => {
        element.click();
        await new Promise((resolve) => setTimeout(resolve, ms));
      }),
    unmount: async () => {
      await act(() => root.unmount());
      for (const [key, descriptor] of saved) {
        if (descriptor) {
          Object.defineProperty(host, key, descriptor);
        } else {
          delete host[key];
        }
      }
    },
  };
}

/** What a stubbed fetch answers for a path: a body (200), a status with one, or a promise of either (pending: never answered). */
export type FetchAnswer = unknown;

interface QueryLibraries {
  QueryClient: new (opts?: object) => { setQueryData: (key: readonly unknown[], data: unknown) => void; getQueryData: (key: readonly unknown[]) => unknown };
  QueryClientProvider: unknown;
}

/**
 * `component` mounted with `props` as a page is (React Query, a router, ConfirmProvider), its queries
 * answered from `seed`, and fetch answered by `answer(path, init)` (undefined: a 404). The fetch
 * stand-in is put back by unmount().
 */
export async function mountPage(
  component: unknown,
  props: object,
  { seed = [], answer = () => undefined }: { seed?: [readonly unknown[], unknown][]; answer?: (path: string, init: { method?: string; body?: unknown }) => FetchAnswer } = {},
): Promise<
  Mounted & {
    client: InstanceType<QueryLibraries["QueryClient"]>;
    requests: { path: string; method: string; body: unknown }[];
    /** The component drawn again with other props (its state kept). */
    setProps: (props: object) => Promise<void>;
  }
> {
  const { QueryClient, QueryClientProvider } = await load<QueryLibraries>("@tanstack", "react-query");
  const { MemoryRouter } = await load<{ MemoryRouter: unknown }>("react-router-dom");
  const { ConfirmProvider } = await loadDashboard<{ ConfirmProvider: unknown }>("components/ConfirmDialog.js");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  for (const [key, data] of seed) {
    client.setQueryData(key, data);
  }
  const host = globalThis as Record<string, unknown>;
  const savedFetch = Object.getOwnPropertyDescriptor(host, "fetch");
  const requests: { path: string; method: string; body: unknown }[] = [];
  host.fetch = async (path: string, init: { method?: string; body?: string } = {}) => {
    const body = typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : init.body;
    requests.push({ path, method: init.method ?? "GET", body });
    let got = await answer(path, { method: init.method, body });
    if (got === undefined) {
      got = { status: 404, body: { error: "not found" } };
    }
    const framed = got !== null && typeof got === "object" && "status" in got && "body" in got ? (got as { status: number; body: unknown }) : { status: 200, body: got };
    // A 204 has no body (Response refuses one).
    return new Response(framed.status === 204 ? null : JSON.stringify(framed.body), { status: framed.status, headers: { "Content-Type": "application/json" } });
  };
  let react: ReactLike | null = null;
  const tree = (React: ReactLike, with_: object) =>
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(MemoryRouter, null, React.createElement(ConfirmProvider, null, React.createElement(component, with_))),
    );
  const mounted = await mountDashboard((React) => {
    react = React;
    return tree(React, props);
  });
  return {
    ...mounted,
    client,
    requests,
    setProps: (next: object) => mounted.render(tree(react as unknown as ReactLike, next)),
    unmount: async () => {
      await mounted.unmount();
      if (savedFetch) {
        Object.defineProperty(host, "fetch", savedFetch);
      } else {
        delete host.fetch;
      }
    },
  };
}
