import { useEffect, useId, useRef, useState, type JSX, type ReactNode } from "react";

interface JsonSchemaProperty {
  type?: string;
  title?: string;
  description?: string;
  enum?: (string | number)[];
  /** What applies while the value is absent: a checkbox shows it then. */
  default?: unknown;
  properties?: Record<string, JsonSchemaProperty>;
}

/**
 * How a field is presented, by key path ("a.b"): a label, a line of help under it, and the key path
 * of a checkbox it only matters with — hidden (its value kept as is) while that box is unticked.
 */
/**
 * A field's hints. `emptyMeans`: what an empty number field stands for, said in place of "Empty: the
 * default, N." where N is no value in the operator's terms (a port of 0 is none). `optionHelp`: a choice's
 * own line of help, by value, after `help`: that of the one selected.
 */
export type JsonSchemaFieldHints = Record<string, { label?: string; help?: string; shownWith?: string; min?: number; max?: number; emptyMeans?: string; options?: Readonly<Record<string, string>>; optionHelp?: Readonly<Record<string, string>> }>;

interface JsonSchemaFormProps {
  schema: { properties?: Record<string, JsonSchemaProperty> } | undefined;
  value: unknown;
  onSubmit: (value: Record<string, unknown>) => void;
  /** Every edit: the whole form's value after it (a page holding the draft across remounts). */
  onChange?: (value: Record<string, unknown>) => void;
  hints?: JsonSchemaFieldHints;
  /** Key paths ("a.b") of the fields holding an unsaved edit: marked "edited" next to their label. */
  edited?: ReadonlySet<string>;
  /**
   * Save does nothing now (a save under way, nothing to save, something to settle first): marked
   * aria-disabled, not disabled, so the button keeps the focus (it would fall to the page).
   */
  submitDisabled?: boolean;
  /** The Save button's text ("Save" by default). */
  submitLabel?: string;
  /** The form's id: a Save button outside it (form=) submits it. */
  id?: string;
  /** No Save button of its own: the caller's, outside the form, submits it (see `id`). */
  hideSubmit?: boolean;
  /** By key path: why a field's value was refused, shown under it and tied to it (aria-invalid, aria-describedby). */
  errors?: Readonly<Record<string, string>>;
}

const ACRONYMS = new Set(["osc", "tcp", "udp", "ip", "url", "id", "usb", "dca"]);

/** "oscMirrorHost" -> "OSC mirror host": the label a field gets when nothing better is given. */
function humanizeKey(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .toLowerCase()
    .split(" ")
    .filter(Boolean)
    .map((word) => (ACRONYMS.has(word) ? word.toUpperCase() : word));
  const sentence = words.join(" ");
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

type FormObject = Record<string, unknown>;

function isFormObject(value: unknown): value is FormObject {
  return typeof value === "object" && value !== null;
}

/** What an input shows for a value: config fields are strings, numbers and booleans. */
function inputText(value: unknown): string {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : "";
}

function cloneValue<T>(value: T): T {
  return value === undefined || value === null ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function coerceEnumValue(propSchema: JsonSchemaProperty, raw: string): string | number {
  if (propSchema.type === "number" || propSchema.type === "integer") {
    return Number(raw);
  }
  return raw;
}

/**
 * Minimal hand-rolled form renderer for a flat-ish JSON Schema (string/number/
 * boolean/enum, at most one level of nested object). Intentionally not a full
 * JSON Schema form library — good enough for a handful of plugin config fields.
 */
export function JsonSchemaForm({ schema, value, onSubmit, onChange, hints, edited, submitDisabled, submitLabel, id, hideSubmit, errors }: JsonSchemaFormProps): JSX.Element {
  const idBase = useId();
  const [state, setState] = useState<FormObject>(() => {
    const initial = cloneValue(value);
    return isFormObject(initial) ? initial : {};
  });
  // Edits only: the value the form starts from is the caller's own.
  const initialState = useRef(state);
  const latestOnChange = useRef(onChange);
  useEffect(() => {
    latestOnChange.current = onChange;
  });
  useEffect(() => {
    if (state !== initialState.current) {
      latestOnChange.current?.(state);
    }
  }, [state]);

  const properties: Record<string, JsonSchemaProperty> = schema?.properties ?? {};

  function getFieldValue(path: string[]): unknown {
    let target: unknown = state;
    for (const key of path) {
      target = isFormObject(target) ? target[key] : undefined;
    }
    return target;
  }

  function updateField(path: string[], fieldValue: unknown): void {
    setState((prev) => {
      const next = cloneValue(prev);
      const key = path.at(-1);
      // An empty path names no field: nothing to write (callers always pass at least one segment).
      if (key === undefined) {
        return prev;
      }
      let target: FormObject = next;
      for (const segment of path.slice(0, -1)) {
        const child = target[segment];
        if (isFormObject(child)) {
          target = child;
        } else {
          const fresh: FormObject = {};
          target[segment] = fresh;
          target = fresh;
        }
      }
      target[key] = fieldValue;
      return next;
    });
  }

  function renderField(key: string, propSchema: JsonSchemaProperty, parentPath: string[]) {
    const path = [...parentPath, key];
    const fieldId = path.join(".");
    const currentValue = getFieldValue(path);
    const hint = hints?.[fieldId];
    if (hint?.shownWith && !getFieldValue(hint.shownWith.split("."))) {
      return null;
    }
    const label = hint?.label ?? propSchema.title ?? humanizeKey(key);
    const isNumber = propSchema.type === "number" || propSchema.type === "integer";
    const defaultNote = !isNumber ? null : hint?.emptyMeans !== undefined ? `Empty: ${hint.emptyMeans}.` : typeof propSchema.default === "number" ? `Empty: the default, ${propSchema.default}.` : null;
    const help = [hint?.help ?? propSchema.description, hint?.optionHelp?.[inputText(currentValue ?? propSchema.default)], defaultNote].filter(Boolean).join(" ");
    const inputId = `${idBase}-${fieldId}`;
    const helpId = `${inputId}-help`;
    const error = errors?.[fieldId];
    const errorId = `${inputId}-error`;
    // Help and error are the field's description, not its name: a screen reader names it by its label.
    const described = [help ? helpId : null, error ? errorId : null].filter(Boolean).join(" ") || undefined;
    const helpText = help ? (
      <small className="json-schema-form__help" id={helpId}>
        {help}
      </small>
    ) : null;
    const errorText = error ? (
      <small className="json-schema-form__error error" id={errorId}>
        {error}
      </small>
    ) : null;
    const isEdited = edited?.has(fieldId) === true;
    const fieldClass = `json-schema-form__field${isEdited ? " json-schema-form__field--edited" : ""}${error ? " json-schema-form__field--invalid" : ""}`;
    // The pill is seen; "(edited)" is what a screen reader hears, in the field's name.
    const mark = isEdited ? (
      <>
        <span className="json-schema-form__mark" aria-hidden="true">
          edited
        </span>
        <span className="visually-hidden"> (edited)</span>
      </>
    ) : null;
    const labelled = (control: ReactNode): JSX.Element => (
      <div key={fieldId} className={fieldClass}>
        <label htmlFor={inputId}>
          {label}
          {mark}
        </label>
        {control}
        {helpText}
        {errorText}
      </div>
    );
    const common = { id: inputId, "aria-describedby": described, "aria-invalid": error ? (true as const) : undefined, "data-field": fieldId };

    // A map or list (e.g. the WING box map) has no flat form; it is edited through its own tool/route.
    // Not rendering it leaves its value untouched in `state`, so saving the form keeps it as-is.
    if ((propSchema.type === "object" && !propSchema.properties) || propSchema.type === "array") {
      return null;
    }

    if (propSchema.type === "object" && propSchema.properties) {
      const children = Object.entries(propSchema.properties)
        .map(([childKey, childSchema]) => renderField(childKey, childSchema, path))
        .filter((child) => child !== null);
      // Nothing editable inside (e.g. the bridge safes, all lists): no empty box with only a title.
      if (children.length === 0) {
        return null;
      }
      return (
        <fieldset key={fieldId} className="json-schema-form__group">
          <legend>{label}</legend>
          {children}
        </fieldset>
      );
    }

    if (propSchema.enum) {
      return labelled(
        <select {...common} value={inputText(currentValue)} onChange={(event) => updateField(path, coerceEnumValue(propSchema, event.target.value))}>
          <option value="" disabled>
            Select...
          </option>
          {propSchema.enum.map((option) => (
            <option key={String(option)} value={String(option)}>
              {hint?.options?.[String(option)] ?? String(option)}
            </option>
          ))}
        </select>,
      );
    }

    if (propSchema.type === "boolean") {
      return (
        <div key={fieldId} className={`${fieldClass} json-schema-form__field--checkbox`}>
          {/* A label of its own around the box: its touch target (styles.css: 44px on a touch screen), the box drawn as before. */}
          <label className="json-schema-form__check-hit">
            <input {...common} type="checkbox" checked={Boolean(currentValue ?? propSchema.default)} onChange={(event) => updateField(path, event.target.checked)} />
          </label>
          <span>
            <label htmlFor={inputId} className="json-schema-form__label">
              {label}
              {mark}
            </label>
            {helpText}
            {errorText}
          </span>
        </div>
      );
    }

    if (isNumber) {
      return labelled(
        <input
          {...common}
          type="number"
          step={propSchema.type === "integer" ? 1 : "any"}
          min={hint?.min}
          max={hint?.max}
          value={inputText(currentValue)}
          onChange={(event) => updateField(path, event.target.value === "" ? undefined : Number(event.target.value))}
        />,
      );
    }

    return labelled(<input {...common} type="text" value={inputText(currentValue)} onChange={(event) => updateField(path, event.target.value)} />);
  }

  return (
    // noValidate: min/max bound the spinners, but a value out of them is refused by the server, which
    // names the field (errors) the same way for every check, not by the browser's own bubble.
    <form
      className="json-schema-form"
      id={id}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (submitDisabled) {
          return;
        }
        onSubmit(state);
      }}
    >
      {Object.entries(properties).map(([key, propSchema]) => renderField(key, propSchema, []))}
      {!hideSubmit && (
        <button type="submit" className="json-schema-form__save" aria-disabled={submitDisabled || undefined}>
          {submitLabel ?? "Save"}
        </button>
      )}
    </form>
  );
}
