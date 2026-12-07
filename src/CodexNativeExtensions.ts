import {RequestError} from "@agentclientprotocol/sdk/unstable";
import type {ClientRequest, ServerNotification} from "./app-server";
import type {CodexAppServerClient} from "./CodexAppServerClient";

/** Non-standard capabilities remain ACP extensions on the existing agent connection. */
export const CODEX_NATIVE_METHODS = {
    "_codex/shell/execute": "thread/shellCommand",
    "_codex/realtime/start": "thread/realtime/start",
    "_codex/realtime/stop": "thread/realtime/stop",
} as const satisfies Record<string, ClientRequest["method"]>;

export type CodexNativeMethod = keyof typeof CODEX_NATIVE_METHODS;

export const CODEX_REALTIME_UPDATE = "_codex/realtime/update";
type RealtimeNotification = Extract<ServerNotification, {method: `thread/realtime/${string}`}>;
export type CodexRealtimeUpdate = RealtimeNotification extends infer N
    ? N extends {
          method: `thread/realtime/${infer Event}`;
          params: {threadId: string};
      }
        ? {
              sessionId: string;
              event: Event;
              data: Omit<N["params"], "threadId">;
          }
        : never
    : never;

export function realtimeUpdate(notification: ServerNotification): CodexRealtimeUpdate | null {
    if (!notification.method.startsWith("thread/realtime/")) return null;
    const event = notification as RealtimeNotification;
    const {threadId, ...data} = event.params;
    return {
        sessionId: threadId,
        event: event.method.slice("thread/realtime/".length),
        data,
    } as CodexRealtimeUpdate;
}

export async function requestCodexNative(
    client: CodexAppServerClient,
    method: CodexNativeMethod,
    params: Record<string, unknown>,
    prepareSession: (id: string) => Promise<void>,
    prepareRealtime?: (id: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>,
): Promise<unknown> {
    const target = CODEX_NATIVE_METHODS[method];
    const {sessionId, threadId, ...data} = params;
    if (typeof sessionId !== "string" || sessionId.trim().length === 0 || threadId !== undefined) {
        throw RequestError.invalidParams(undefined, "Expected sessionId; threadId is owned by the ACP adapter");
    }
    // Stop must remain available for a thread that became read-only during a voice session.
    await prepareSession(sessionId);
    return client.connection.sendRequest(target, {
        ...(method === "_codex/realtime/start" && prepareRealtime ? await prepareRealtime(sessionId, data) : data),
        threadId: sessionId,
    });
}
