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
    expect(await render({}, true)).to.match(/<input type="checkbox" checked=""/);
    expect(await render({}, false)).to.not.include('checked=""');
    expect(await render({})).to.not.include('checked=""');
    expect(await render({ strict: false }, true)).to.not.include('checked=""');
    expect(await render({ strict: true }, false)).to.include('checked=""');
  });
});
