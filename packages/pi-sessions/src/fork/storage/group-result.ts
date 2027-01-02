import type { ArchiveItemResult } from "./backend.ts";
export class ArchiveGroupError extends Error {
  readonly results: ArchiveItemResult[];
  constructor(results: ArchiveItemResult[]) {
    const details = results.map((item) => {
      const name =
        typeof item.source === "string" ? item.source : item.source.key;
      const residual = item.residuals?.length
        ? `residual: ${item.residuals.join(", ")}`
        : item.status === "failed"
          ? "source retained or unconfirmed"
          : "";
      return [
        item.status,
        item.stage,
        name,
        item.error,
        item.publishedTarget && `published target: ${item.publishedTarget}`,
        item.pendingFailure &&
          `pending marker cleanup failed: ${item.pendingFailure}`,
        residual,
      ]
        .filter(Boolean)
        .join(": ");
    });
    const pending = results.find((item) => item.pendingFailure)?.pendingFailure;
    const paths = (status: ArchiveItemResult["status"]) =>
      results
        .filter((item) => item.status === status)
        .map((item) =>
          typeof item.source === "string" ? item.source : item.source.key,
        )
        .join(", ");
    const onlyBookkeeping = results.every(
      (item) => item.status === "completed" || item.status === "unattempted",
    );
    super(
      onlyBookkeeping && pending
        ? `Completed transfers: ${paths("completed")}; pending marker cleanup failed for completed path ${pending}; not attempted: ${paths("unattempted")}`
        : details.join("; "),
    );
    this.results = results;
  }
}
export function requireComplete(results: ArchiveItemResult[]) {
  if (results.some((item) => item.status !== "completed"))
    throw new ArchiveGroupError(results);
  return results;
}
