/** A setting refused: its dotted path ("host", "sync.peerHost") and why. What a 422's `errors` lists. */
export interface FieldProblem {
  readonly field: string;
  readonly message: string;
}

/** The host settings a refusal may be judged with as saved, and what the refusal calls each (judgedAsSavedNote). */
export const JUDGED_HOSTS = { host: "the console's host", "sync.peerHost": "the second console's host" } as const;

/** Said after a refusal that rests on a host as saved, the new one being refused itself. */
export function judgedAsSavedNote(setting: keyof typeof JUDGED_HOSTS, value: string): string {
  return ` (Judged with ${JUDGED_HOSTS[setting]} as currently saved, "${value}": the new one is refused.)`;
}

/** `message` without the notes (judgedAsSavedNote) about a host that is `refused` no more: corrected since. */
export function withoutStaleHostNotes(message: string, refused: (setting: string) => boolean): string {
  let said = message;
  for (const [setting, label] of Object.entries(JUDGED_HOSTS)) {
    if (!refused(setting)) {
      said = said.replace(new RegExp(` \\(Judged with ${label} as currently saved, "[^"]*": the new one is refused\\.\\)`), "");
    }
  }
  return said;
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
