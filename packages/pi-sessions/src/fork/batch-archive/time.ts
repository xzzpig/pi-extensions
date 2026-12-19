export function parseBatch(args: string, now = Date.now()) {
  const [value, flag, ...rest] = args.trim().split(/\s+/);
  const invalid = new Error(
    "Usage: /archive <YYYY-MM-DD | positive integer + h/d/w> [--all]",
  );
  if (rest.length || (flag !== undefined && flag !== "--all")) throw invalid;
  let cutoff: number;
  if (/^\d{4}-\d\d-\d\d$/.test(value)) {
    const [y, m, d] = value.split("-").map(Number);
    const date = new Date(value + "T00:00:00");
    if (
      date.getFullYear() !== y ||
      date.getMonth() !== m - 1 ||
      date.getDate() !== d ||
      date.getHours() !== 0
    )
      throw invalid;
    cutoff = date.getTime();
  } else {
    const match = /^(\d+)([hdw])$/.exec(value);
    if (!match) throw invalid;
    const hours =
      Number(match[1]) * (match[2] === "w" ? 168 : match[2] === "d" ? 24 : 1);
    cutoff = now - hours * 3600000;
    if (
      !hours ||
      !Number.isSafeInteger(hours * 3600000) ||
      !Number.isFinite(new Date(cutoff).getTime())
    )
      throw invalid;
  }
  return { cutoff, all: !!flag };
}
