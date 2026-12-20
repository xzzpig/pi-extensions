import { validateChangeId } from "./change-paths.ts";

export const FLOW_SUBCOMMANDS = [
  "explore",
  "plan",
  "implement",
  "status",
  "resume",
  "cancel",
] as const;

/** Pi replaces the entire argument prefix with the returned value. No project I/O. */
export function completeFlowCommand(argumentPrefix: string) {
  const prefix = argumentPrefix.trimStart();
  if (!/\s/u.test(prefix)) {
    const matches = FLOW_SUBCOMMANDS.filter((name) => name.startsWith(prefix));
    return matches.length
      ? matches.map((name) => ({ value: name, label: name }))
      : null;
  }
  const fragment = /\S+$/u.exec(argumentPrefix)?.[0];
  if (!fragment?.startsWith("-")) return null;
  const before = argumentPrefix.slice(0, -fragment.length);
  const [command, ...args] = before.trim().split(/\s+/u);
  if (command !== "plan" && command !== "implement") return null;
  const ids =
    command === "plan" ? args.filter((arg) => arg !== "--agent") : args;
  const hasAgent = ids.length !== args.length;
  if (ids.length > 1 || args.length - ids.length > 1) return null;
  if (ids.length) {
    try {
      validateChangeId(ids[0]);
    } catch {
      return null;
    }
  }
  const modes =
    command === "plan"
      ? [
          ...(hasAgent
            ? []
            : [{ label: "--agent", description: "规划委托编排" }]),
          { label: "--", description: "附加规划消息" },
        ]
      : [
          { label: "--agent", description: "委托实现" },
          { label: "--direct", description: "在当前会话直接实现" },
        ];
  const matches = modes.filter(
    ({ label }) => label.startsWith(fragment) && label !== fragment,
  );
  return matches.length
    ? matches.map((item) => ({ ...item, value: before + item.label }))
    : null;
}
