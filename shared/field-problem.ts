/** A setting refused: its dotted path ("host", "sync.peerHost") and why. What a 422's `errors` lists. */
export interface FieldProblem {
  readonly field: string;
  readonly message: string;
}

/** `body[key]` of an error body, undefined when the body is no object. */
export function bodyField(body: unknown, key: string): unknown {
  return typeof body === "object" && body !== null ? (body as Record<string, unknown>)[key] : undefined;
}

/** `value` is a FieldProblem as JSON carries one. */
export function isFieldProblem(value: unknown): value is FieldProblem {
  return typeof bodyField(value, "field") === "string" && typeof bodyField(value, "message") === "string";
}

/** The `errors` of an error body (a 422's settings refused), null when it carries no such list. */
export function errorProblems(body: unknown): FieldProblem[] | null {
  const errors = bodyField(body, "errors");
  const problems = Array.isArray(errors) ? errors.filter(isFieldProblem) : [];
  return problems.length > 0 ? problems : null;
}
