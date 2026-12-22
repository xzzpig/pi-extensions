import { randomUUID } from "node:crypto";
import {
  requestEvent,
  RpcError,
  type EventBus,
  type WaitOptions,
} from "./events.ts";
import { isRecord } from "./subscriptions.ts";
type Guard<T> = (raw: unknown) => raw is T;
type Value<G> = G extends Guard<infer T> ? T : never;
type Schema = Record<
  string,
  { params: Guard<unknown>; result: Guard<unknown> }
>;
type Handlers<S extends Schema> = {
  [K in keyof S]: (
    params: Value<S[K]["params"]>,
  ) => Value<S[K]["result"]> | Promise<Value<S[K]["result"]>>;
};
export function defineRpc<S extends Schema>(
  namespace: string,
  version: number,
  methods: S,
) {
  const base = `${namespace}:rpc:v${version}`,
    request = `${base}:request`,
    reply = (id: string) => `${base}:reply:${id}`;
  function client(bus: EventBus) {
    return {
      call<K extends keyof S & string>(
        method: K,
        params: Value<S[K]["params"]>,
        options: WaitOptions,
      ): Promise<Value<S[K]["result"]>> {
        const requestId = randomUUID();
        return requestEvent(bus, {
          ...options,
          request,
          response: reply(requestId),
          payload: { version, requestId, method, params },
          match: (r) =>
            isRecord(r) &&
            r.version === version &&
            r.requestId === requestId &&
            r.method === method,
          decode: (r) => {
            if (isRecord(r)) {
              if (
                r.success === false &&
                isRecord(r.error) &&
                typeof r.error.message === "string"
              )
                throw new RpcError("REMOTE", r.error.message);
              if (r.success === true && methods[method]?.result(r.data))
                return r.data as Value<S[K]["result"]>;
            }
            throw new RpcError("PROTOCOL", "无效回复");
          },
        });
      },
    };
  }
  function serve(bus: EventBus, handlers: Handlers<S>) {
    return bus.on(request, async (raw) => {
      if (!isRecord(raw) || raw.version !== version) return;
      const { requestId, method, params } = raw;
      if (
        typeof requestId !== "string" ||
        !requestId.trim() ||
        typeof method !== "string" ||
        !method.trim()
      )
        return;
      const identity = { version, requestId, method };
      let data: unknown;
      try {
        if (!Object.hasOwn(methods, method)) throw Error("未知方法");
        const schema = methods[method];
        const handler = handlers[method];
        if (!schema || !handler) throw Error("未知方法");
        if (!schema.params(params)) throw Error("参数无效");
        data = await handler(params as Value<S[string]["params"]>);
        if (!schema.result(data)) throw Error("返回值无效");
      } catch (e) {
        bus.emit(reply(requestId), {
          ...identity,
          success: false,
          error: { message: errorMessage(e) },
        });
        return;
      }
      bus.emit(reply(requestId), { ...identity, success: true, data });
    });
  }
  return { client, serve };
}

function errorMessage(reason: unknown): string {
  try {
    return String(reason instanceof Error ? reason.message : reason);
  } catch {
    return "RPC 处理失败";
  }
}
