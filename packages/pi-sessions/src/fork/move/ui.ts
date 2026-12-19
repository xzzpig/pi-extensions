import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  Input,
  matchesKey,
  wrapTextWithAnsi,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import type { SessionRecord } from "../../types.ts";
import { check, planMove } from "./plan.ts";
import { includeArtifacts, type Prepared } from "./artifacts.ts";
import { completeMove, targetDirectory } from "./target.ts";
import { assertDistinctSessionRoots } from "../session-catalog.ts";

export const moveKey = (key: string) => matchesKey(key, "ctrl+g");
const clean = (text: string) => text.replace(/\p{Cc}/gu, "?");
export class MoveDialog {
  private input = new Input();
  private family = false;
  private confirm = false;
  private error = "";
  private scroll = 0;
  private choices: string[] = [];
  private index = 0;
  private plans = new Map<boolean, Prepared | string>();
  constructor(
    private ctx: ExtensionCommandContext,
    private record: SessionRecord | undefined,
    private done: (plan?: Prepared) => void,
    initial = "",
    family = false,
  ) {
    check(!record?.remote && !record?.archived, "归档会话请先恢复");
    check(record || ctx.sessionManager.getSessionFile(), "没有持久会话");
    this.family = family;
    this.input.setValue(initial);
    if (initial) this.preview();
  }
  private preview() {
    try {
      assertDistinctSessionRoots();
      const target = targetDirectory(this.input.getValue(), this.ctx.cwd).dir;
      const current = () => ({
        file: this.ctx.sessionManager.getSessionFile(),
        id: this.ctx.sessionManager.getSessionId(),
      });
      const source = this.record?.info.path ?? current().file;
      check(source, "没有持久会话");
      for (const family of [false, true]) {
        try {
          this.plans.set(
            family,
            includeArtifacts(
              planMove({
                source,
                current,
                expected: this.record?.physicalIdentity && {
                  ...this.record.physicalIdentity,
                  id: this.record.info.id,
                },
                target,
                family,
              }),
            ),
          );
        } catch (e) {
          this.plans.set(family, String(e));
        }
      }
      const single = this.plans.get(false);
      if (
        single &&
        typeof single !== "string" &&
        !single.children.length &&
        !single.moves[0].header.parentSession
      )
        this.confirm = true;
    } catch (e) {
      this.error = String(e);
    }
  }
  invalidate() {
    this.input.invalidate();
  }
  handleInput(key: string) {
    if (matchesKey(key, "escape") || matchesKey(key, "ctrl+c"))
      return this.done();
    if (!this.plans.size) {
      this.error = "";
      if (matchesKey(key, "tab")) {
        if (!this.choices.length)
          this.choices = completeMove(
            this.input.getValue(),
            this.ctx.cwd,
          ).filter((x) => x !== "--family ");
        if (this.choices.length)
          this.input.setValue(this.choices[this.index++ % this.choices.length]);
        return;
      }
      this.choices = [];
      this.index = 0;
      if (matchesKey(key, "enter")) this.preview();
      else this.input.handleInput(key);
      return;
    }
    if (matchesKey(key, "tab") && !this.confirm) {
      this.family = !this.family;
      this.scroll = 0;
      return;
    }
    if (matchesKey(key, "up")) this.scroll = Math.max(0, this.scroll - 1);
    if (matchesKey(key, "down")) this.scroll++;
    const plan = this.plans.get(this.family);
    if (matchesKey(key, "enter") && plan && typeof plan !== "string") {
      if (this.confirm) this.done(plan);
      else {
        this.confirm = true;
        this.scroll = 0;
      }
    }
  }
  render(width: number) {
    const w = Math.max(1, width - 2);
    const line = (s: string) => truncateToWidth(clean(s), w);
    if (!this.plans.size)
      return [
        line("迁移会话 · 目标目录（Tab 补全，Enter 预览，Esc 取消）"),
        ...this.input.render(w),
        line(this.error),
      ];
    const p = this.plans.get(this.family);
    const title = `${this.confirm ? "确认迁移" : "迁移范围"} · ${this.family ? "整个家族" : "仅此会话"}`;
    const rows: string[] = [],
      warnings: string[] = [];
    if (!p || typeof p === "string") rows.push(p || "不可用");
    else {
      rows.push(
        `${p.moves.length} 个会话 → ${p.target.dir}`,
        ...p.moves.map(
          (m) =>
            `${m.path === p.source ? "▶ " : ""}${m.path}${m.header.parentSession ? " ← " + m.header.parentSession : ""}`,
        ),
      );
      if (!this.family)
        rows.push(
          ...(p.moves[0].header.parentSession ? ["脱离父会话，生成新 ID"] : []),
          ...p.children.map((x) => "将断链：" + x.path),
        );
      rows.push(
        ...(p.artifacts.length ? [`随迁文件 ${p.artifacts.length} 项`] : []),
        ...p.artifacts.map((a) => `${a.path} → ${a.dest}`),
        ...p.left.map((f) => `留在原位：${f}（${p.reasons[f]}）`),
      );
      if (p.active) {
        warnings.push("将在目标目录重启 Pi。");
        const leaf = p.moves.find((m) => m.dest === p.active)?.leaf;
        if (
          leaf === undefined ||
          this.ctx.sessionManager.getLeafId?.() !== leaf
        )
          warnings.push("/tree 选择可能丢失，回到默认分支末端。");
      }
    }
    const lines = rows.flatMap((s) => wrapTextWithAnsi(clean(s), w));
    const limit = Math.max(
      2,
      (process.stdout.rows || 24) - 5 - warnings.length,
    );
    this.scroll = Math.min(this.scroll, Math.max(0, lines.length - limit));
    return [
      line(title),
      ...lines.slice(this.scroll, this.scroll + limit),
      ...warnings.map(line),
      line(
        [
          ...(this.confirm ? [] : ["Tab 切换范围"]),
          ...(p && typeof p !== "string"
            ? [this.confirm ? "Enter 迁移" : "Enter 下一步"]
            : []),
          ...(lines.length > limit ? ["↑↓ 滚动"] : []),
          "Esc 取消",
        ].join(" · "),
      ),
    ];
  }
}
