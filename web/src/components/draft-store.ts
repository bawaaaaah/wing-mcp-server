import { markUnsaved } from "./unsaved.js";

/**
 * A tab's unsaved edits, held outside any component: leaving the tab, or the page being unmounted
 * without anyone leaving it (the session expired, a 401, a sign-out in another browser tab: the
 * sign-in form takes its place), keeps them, and the tab picks them up again once it is shown, after
 * a new sign-in by the same operator too (the same token or passkey; someone else signing in drops
 * them: draft-owner.ts). While one is held it is registered as unsaved (unsaved.ts: reload and close ask,
 * Sign out asks), the page mounted or not. Dropped only on purpose: discard() (the operator chose to
 * leave the page, or signed out), or set(null) by its owner (saved, or edited back to what is saved).
 */
export interface DraftStore<T> {
  /** The edits as last set (null: none). */
  get: () => T | null;
  /** Replaces the edits; null: none left. */
  set: (value: T | null) => void;
  /** Whether edits are held (for useSyncExternalStore). */
  pending: () => boolean;
  subscribe: (listener: () => void) => () => void;
  /** Drops the edits: the operator chose to lose them. */
  discard: () => void;
}

const stores = new Set<DraftStore<unknown>>();

/** A draft store registered as unsaved under `what` ("Patch", "Config settings") while it holds edits. */
export function createDraftStore<T>(what: string): DraftStore<T> {
  let value: T | null = null;
  let unregister: (() => void) | null = null;
  const listeners = new Set<() => void>();
  const store: DraftStore<T> = {
    get: () => value,
    set: (next) => {
      if (next === value) {
        return;
      }
      value = next;
      if (next !== null) {
        unregister ??= markUnsaved(what);
      } else if (unregister) {
        unregister();
        unregister = null;
      }
      for (const listener of [...listeners]) {
        listener();
      }
    },
    pending: () => value !== null,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    discard: () => store.set(null),
  };
  stores.add(store as DraftStore<unknown>);
  return store;
}

/** Every draft dropped: the operator left the page in its dialog, or signed out. */
export function discardAllDrafts(): void {
  for (const store of stores) {
    store.discard();
  }
}
