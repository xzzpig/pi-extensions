import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { createSubagentFleet } from "../extensions/starline/subagent-fleet";

it("合并刷新，失败保留快照，销毁后不写回", async () => {
	vi.useFakeTimers();
	const e = new EventEmitter();
	const bus = {
		on(k: string, f: (x: unknown) => void) {
			e.on(k, f);
			return () => {
				e.off(k, f);
			};
		},
		emit(k: string, x: unknown) {
			e.emit(k, x);
		},
	};
	const ids: string[] = [];
	e.on("subagents:rpc:v1:request", ({ requestId }) => ids.push(requestId));
	const reply = (requestId: string, totalActive: number) =>
		e.emit(`subagents:rpc:v1:reply:${requestId}`, {
			requestId,
			version: 1,
			success: true,
			data: { fleet: { version: 1, totalActive, entries: [] } },
		});
	const onChange = vi.fn(),
		fleet = createSubagentFleet(bus, { onChange });
	try {
		fleet.refresh();
		fleet.refresh();
		await vi.advanceTimersByTimeAsync(150);
		expect(ids).toHaveLength(1);
		reply(ids[0], 2);
		await vi.advanceTimersByTimeAsync(0);
		const failed = fleet.fetch(10);
		await vi.advanceTimersByTimeAsync(10);
		expect(await failed).toBeUndefined();
		expect(fleet.snapshot().totalActive).toBe(2);
		const queued = fleet.fetch(),
			pending = fleet.fetch();
		reply(ids[2], 4);
		fleet.dispose();
		reply(ids[3], 6);
		expect(await Promise.all([queued, pending])).toEqual([undefined, undefined]);
		expect(fleet.snapshot().totalActive).toBe(0);
		expect(onChange).toHaveBeenCalledOnce();
	} finally {
		vi.useRealTimers();
	}
});
