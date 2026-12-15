/**
 * The Config tab's draft: only the fields edited in the form, each with the value it had when the
 * edit started (its base). The rest of the config is not part of the draft, so a change made
 * elsewhere meanwhile (Sync turned off, the bridge, show mode, profiles, a tool) is neither shown as
 * an edit nor sent back by Save.
 */
export interface ConfigDraft {
  /** The edited top-level fields, as edited. */
  fields: Record<string, unknown>;
  /** The value each edited field had when its edit started. */
  base: Record<string, unknown>;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The draft once the form reads `value`. `mounted` is what the form was given when it mounted (its
 * own state starts from it): a field the form still reads as it was given is not edited by the form,
 * whatever the config holds now. A field back to its base leaves the draft; no field left: null.
 */
export function configDraftAfterChange(prev: ConfigDraft | null, mounted: Record<string, unknown>, value: Record<string, unknown>): ConfigDraft | null {
  const fields: Record<string, unknown> = {};
  const base: Record<string, unknown> = {};
  for (const [key, next] of Object.entries(value)) {
    const held = prev !== null && Object.hasOwn(prev.fields, key);
    if (!held && same(next, mounted[key])) continue;
    const from = held ? prev.base[key] : mounted[key];
    if (same(next, from)) continue;
    fields[key] = next;
    base[key] = from;
  }
  return Object.keys(fields).length === 0 ? null : { fields, base };
}

/** What the form shows: the config as it is now, the edited fields over it. */
export function configFormValue(current: Record<string, unknown>, draft: ConfigDraft | null): Record<string, unknown> {
  return draft === null ? current : { ...current, ...draft.fields };
}

/** Whether the draft holds an edit (a draft back to its base is null). */
export function configDraftPending(draft: ConfigDraft | null): boolean {
  return draft !== null && Object.keys(draft.fields).length > 0;
}
