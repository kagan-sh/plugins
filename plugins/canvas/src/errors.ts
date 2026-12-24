/** One line for a person: the message of an Error, or the value as text. */
export function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** The first problem a boundary check found, as one sentence. */
export function plainIssue(error: { issues: readonly { path: PropertyKey[]; message: string }[] }): string {
  const issue = error.issues[0]!;
  const where = issue.path.length === 0 ? "" : ` (${issue.path.map(String).join(" › ")})`;
  return `That change is not valid${where}: ${issue.message}`;
}
