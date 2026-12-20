const boundary = "\n\n用户补充：\n";

export function withPlanMessage(start: string, message?: string) {
  return message ? start + boundary + message : start;
}

// Only called for recognized planning entries in the captured branch.
export function readPlanMessage(start: string) {
  const index = start.indexOf(boundary);
  if (index < 0) return;
  const message = start.slice(index + boundary.length);
  return message.trim() ? message : undefined;
}
