export const FLOW_SUBCOMMANDS = [
  "explore",
  "plan",
  "implement",
  "status",
  "resume",
  "cancel",
] as const;

/** Pi replaces the first argument with the returned value. No project I/O. */
export function completeFlowCommand(argumentPrefix: string) {
  const prefix = argumentPrefix.trimStart();
  if (/\s/u.test(prefix)) return null;
  const matches = FLOW_SUBCOMMANDS.filter((name) => name.startsWith(prefix));
  return matches.length
    ? matches.map((name) => ({ value: name, label: name }))
    : null;
}
