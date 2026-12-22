export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
type Handler = (value: Record<string, unknown>) => void;
export function subscribeMatching(
  bus: {
    on(channel: string, fn: (value: unknown) => void): void | (() => void);
  },
  identity: Readonly<Record<string, unknown>>,
  handlers: Record<string, Handler>,
) {
  const fields = Object.entries(identity);
  if (!fields.length) throw Error("缺少身份字段");
  const callbacks = new Map(Object.entries(handlers));
  const stops: Array<() => void> = [];
  function dispose() {
    callbacks.clear();
    for (const stop of stops.splice(0)) {
      try {
        stop();
      } catch {
        // 回调表已清空，仍需释放其他频道并保留原始注册错误。
      }
    }
  }
  try {
    for (const channel of callbacks.keys()) {
      const stop = bus.on(channel, (value) => {
        const callback = callbacks.get(channel);
        if (
          callback &&
          isRecord(value) &&
          fields.every(([k, v]) => Object.hasOwn(value, k) && value[k] === v)
        )
          callback(value);
      });
      if (stop) stops.push(stop);
    }
  } catch (error) {
    dispose();
    throw error;
  }
  return dispose;
}
