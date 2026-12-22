export interface EventBus {
  on(channel: string, handler: (value: unknown) => void): () => void;
  emit(channel: string, payload: unknown): void;
}
export interface WaitOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}
export class RpcError extends Error {
  readonly code: "TIMEOUT" | "ABORTED" | "PROTOCOL" | "REMOTE";
  constructor(code: RpcError["code"], message: string) {
    super(message);
    this.code = code;
  }
}
export function requestEvent<T>(
  bus: EventBus,
  options: WaitOptions & {
    request: string;
    response: string;
    payload: unknown;
    match: (value: unknown) => boolean;
    decode: (value: unknown) => T;
  },
): Promise<T> {
  const { signal } = options;
  return new Promise((resolve, reject) => {
    let done = false,
      off: (() => void) | undefined,
      timer: ReturnType<typeof setTimeout> | undefined;
    function finish(deliver: () => void) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      try {
        off?.();
      } catch {
        // 已关闭交付，退订异常不能覆盖首次结果。
      }
      try {
        deliver();
      } catch (error) {
        reject(error);
      }
    }
    const fail = (error: unknown) => finish(() => reject(error));
    const abort = () => fail(new RpcError("ABORTED", "请求已取消"));
    if (signal?.aborted) return abort();
    try {
      off = bus.on(options.response, (value) => {
        if (done) return;
        try {
          if (options.match(value)) {
            finish(() => resolve(options.decode(value)));
          }
        } catch (error) {
          fail(error);
        }
      });
      if (done) {
        off();
        return;
      }
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) return abort();
      timer = setTimeout(
        () => fail(new RpcError("TIMEOUT", "等待回复超时")),
        options.timeoutMs,
      );
      bus.emit(options.request, options.payload);
    } catch (error) {
      fail(error);
    }
  });
}
