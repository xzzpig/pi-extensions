import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export interface CancelStopTarget {
  readonly id: string;
  readonly label: string;
}

export async function pickCancelStops(
  ctx: Pick<ExtensionContext, "mode" | "hasUI" | "ui">,
  targets: readonly CancelStopTarget[],
): Promise<readonly CancelStopTarget[] | undefined> {
  if (!targets.length) return [];
  if (ctx.mode !== "tui") {
    const keep = await ctx.ui.confirm(
      "Clear without requesting stops?",
      "Run this command in the Pi terminal to select individual runs. No running subagent will be stopped here.",
    );
    return keep === true ? [] : undefined;
  }
  return (
    (await ctx.ui.custom<readonly CancelStopTarget[] | undefined>(
      (tui, _theme, keys, done) => {
        const selected = new Set<number>();
        let cursor = 0;
        return {
          invalidate() {},
          handleInput(input) {
            if (input === "\t" || input === "\x1b[9u") {
              if (!selected.delete(cursor)) selected.add(cursor);
            } else if (keys.matches(input, "tui.select.up")) {
              cursor = Math.max(0, cursor - 1);
            } else if (keys.matches(input, "tui.select.down")) {
              cursor = Math.min(targets.length - 1, cursor + 1);
            } else if (keys.matches(input, "tui.select.confirm")) {
              done(targets.filter((_target, i) => selected.has(i)));
              return;
            } else if (keys.matches(input, "tui.select.cancel")) {
              done(undefined);
              return;
            } else return;
            tui.requestRender();
          },
          render(width) {
            const first = Math.max(0, cursor - 7);
            return [
              "Stop selected runs (optional)",
              `Tab toggles | Enter confirms ${selected.size} | Esc aborts`,
              ...targets
                .slice(first, first + 8)
                .map(({ id, label }, offset) => {
                  const i = first + offset;
                  return `${i === cursor ? ">" : " "} [${selected.has(i) ? "x" : " "}] ${id} ${label}`;
                }),
            ].map((line) => line.slice(0, Math.max(0, width)));
          },
        };
      },
      { overlay: true, overlayOptions: { anchor: "center", width: 84 } },
    )) ?? undefined
  );
}
