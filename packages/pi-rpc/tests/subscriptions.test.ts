import { it, expect, vi } from "vitest";
import { subscribeMatching } from "../src/subscriptions.js";
import { Bus } from "./bus.js";
it("交错与释放", () => {
  const b = new Bus(),
    a = vi.fn(),
    z = vi.fn(),
    other = vi.fn(),
    id = { x: 1, y: 2 };
  const off = subscribeMatching(b, id, { a, z }),
    end = subscribeMatching(b, { x: 2 }, { a: other });
  for (const v of [null, { x: 1 }, { ...id, y: 3 }, id]) b.emit("a", v);
  b.emit("z", id);
  off();
  off();
  b.emit("z", id);
  b.emit("a", { x: 2 });
  for (const fn of [a, z, other]) expect(fn).toHaveBeenCalledOnce();
  end();
  expect(b.events.eventNames()).toEqual([]);
});
it("回滚与无退订", () => {
  const b = new Bus(),
    a = vi.fn();
  expect(() =>
    subscribeMatching(
      {
        on(k, f) {
          if (k === "z") throw Error("bad");
          return b.on(k, f);
        },
      },
      { x: 1 },
      { a, z: a },
    ),
  ).toThrow("bad");
  expect(b.events.eventNames()).toEqual([]);
  const off = subscribeMatching(
    {
      on(k, f) {
        b.on(k, f);
      },
    },
    { x: 1 },
    { a },
  );
  off();
  b.emit("a", { x: 1 });
  expect(a).not.toHaveBeenCalled();
});
it.each([true, false])("退订抛错仍清理所有频道，回滚=%s", (rollback) => {
  const bus = new Bus(),
    listener = vi.fn();
  const register = () =>
    subscribeMatching(
      {
        on(channel, fn) {
          if (rollback && channel === "c") throw Error("register");
          const off = bus.on(channel, fn);
          return () => {
            off();
            if (channel === "a") throw Error("off");
          };
        },
      },
      { id: 1 },
      { a: listener, b: listener, c: listener },
    );
  if (rollback) expect(register).toThrow("register");
  else register()();
  expect(bus.events.eventNames()).toEqual([]);
});
