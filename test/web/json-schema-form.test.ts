// The config form's checkbox for a setting absent from the saved config shows what applies then
// (the schema's default), not an unticked box.

import { expect } from "chai";
import { loadDashboard, renderDashboard } from "./render-dashboard.js";

describe("JsonSchemaForm: a boolean absent from the value", () => {
  let JsonSchemaForm: unknown;
  before(async () => {
    ({ JsonSchemaForm } = await loadDashboard<{ JsonSchemaForm: unknown }>("components/JsonSchemaForm.js"));
  });

  const render = (value: object, defaultValue?: boolean) =>
    renderDashboard(JsonSchemaForm, {
      schema: { properties: { strict: { type: "boolean", ...(defaultValue === undefined ? {} : { default: defaultValue }) } } },
      value,
      onSubmit: () => undefined,
    });

  it("is ticked when its default is true, and follows the value when set", async () => {
    expect(await render({}, true)).to.match(/<input[^>]*type="checkbox"[^>]*checked=""/);
    expect(await render({}, false)).to.not.include('checked=""');
    expect(await render({})).to.not.include('checked=""');
    expect(await render({ strict: false }, true)).to.not.include('checked=""');
    expect(await render({ strict: true }, false)).to.include('checked=""');
  });
});

// Opus UI review (W4-W6): names from the label alone, help and refusals as descriptions, Save kept
// focusable while it does nothing, numbers bounded and their default said.
describe("JsonSchemaForm: accessible fields", () => {
  let JsonSchemaForm: unknown;
  before(async () => {
    ({ JsonSchemaForm } = await loadDashboard<{ JsonSchemaForm: unknown }>("components/JsonSchemaForm.js"));
  });
  const schema = { properties: { oscPort: { type: "integer", default: 2223 }, strict: { type: "boolean" } } };
  const hints = { oscPort: { label: "OSC port", help: "UDP control port.", min: 1, max: 65535 }, strict: { label: "Strict", help: "A long help text." } };

  it("names a field by its label; its help (and the default an empty number takes) describe it", async () => {
    const html = await renderDashboard(JsonSchemaForm, { schema, hints, value: { oscPort: 2223 }, onSubmit: () => undefined, edited: new Set(["strict"]) });
    // The help is outside the <label>: not part of the name.
    expect(html).to.match(/<label for="([^"]+)-oscPort">OSC port<\/label><input id="\1-oscPort" aria-describedby="\1-oscPort-help"/);
    expect(html).to.match(/type="number" step="1" min="1" max="65535"/);
    expect(html).to.match(/<small class="json-schema-form__help" id="[^"]+-oscPort-help">UDP control port\. Empty: the default, 2223\.<\/small>/);
    // The checkbox: labelled by its own label element, the pill hidden, "(edited)" said.
    expect(html).to.match(/<label for="[^"]+-strict" class="json-schema-form__label">Strict<span class="json-schema-form__mark" aria-hidden="true">edited<\/span><span class="visually-hidden"> \(edited\)<\/span><\/label>/);
  });

  it("ties a refusal to its field (aria-invalid, aria-describedby) and keeps Save focusable (aria-disabled)", async () => {
    const html = await renderDashboard(JsonSchemaForm, { schema, hints, value: {}, onSubmit: () => undefined, errors: { oscPort: "Must be 1-65535." }, submitDisabled: true });
    expect(html).to.match(/aria-describedby="([^"]+)-oscPort-help \1-oscPort-error" aria-invalid="true"/);
    expect(html).to.match(/<small class="json-schema-form__error error" id="[^"]+-oscPort-error">Must be 1-65535\.<\/small>/);
    expect(html).to.match(/<button type="submit" class="json-schema-form__save" aria-disabled="true">Save<\/button>/);
    expect(html).to.not.match(/disabled=""/);
  });
});
