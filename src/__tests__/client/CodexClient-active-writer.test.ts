import {expect, test, vi} from "vitest";
import {CodexClient} from "../../client/CodexClient";

test("a conversation another Codex client writes is shown read-only from its history", async () => {
    const activeWriter = Object.assign(new Error("in use"), {code: -32600, data: {reason: "thread_active_writer", threadId: "s"}});
    const request = vi.fn(async (method: string, _params: Record<string, unknown>) => {
        if (method === "session/resume") throw activeWriter;
        if (method === "_codex/session_history") {
            return {
                sessionId: "s", consistency: "live", revision: null, nextCursor: null, complete: true,
                turns: [{
                    turnId: "t1", itemsView: "full", startedAt: 100, completedAt: 105, status: "completed",
                    updates: [
                        {sessionUpdate: "user_message", messageId: "u1", content: [{type: "text", text: "question"}]},
                        {sessionUpdate: "agent_message", messageId: "a1", content: [{type: "text", text: "answer"}]},
                    ],
                }],
            };
        }
        return {};
    });
    const codex = new CodexClient(() => Promise.reject(new Error("not connected")), {agentId: "agent", launch: {engine: "codex"}});
    const initialized = {capabilities: {_meta: {codex: {sessionHistory: {version: 2, items: true, modes: ["browse", "export"]}}}}};
    const agent = {request, initialized};
    Object.assign(codex, {agent, live: () => agent});
    (codex as unknown as {set(patch: {agent: unknown}): void}).set({agent: initialized});
    await codex.open("s", "/work");
    const session = codex.state.sessions["s"]!;
    expect(session).toMatchObject({readOnly: "activeWriter", attached: false, restoring: false, error: null});
    expect(JSON.stringify(session.items)).toContain("answer");
    expect(request.mock.calls.map(([method]) => method)).toEqual(expect.arrayContaining(["session/resume", "_codex/session_history"]));
});

test("a conversation on a model provider the agent does not run it on is shown read-only from its history", async () => {
    const notConfigured = Object.assign(new Error("This chat uses model provider \"gateway\", which is not configured."), {
        code: -32600,
        data: {reason: "model_provider_not_configured", sessionId: "s", modelProvider: "gateway"},
    });
    const request = vi.fn(async (method: string, _params: Record<string, unknown>) => {
        if (method === "session/resume") throw notConfigured;
        if (method === "_codex/session_history") {
            return {
                sessionId: "s", consistency: "live", revision: null, nextCursor: null, complete: true,
                turns: [{
                    turnId: "t1", itemsView: "full", startedAt: 100, completedAt: 105, status: "completed",
                    updates: [
                        {sessionUpdate: "user_message", messageId: "u1", content: [{type: "text", text: "question"}]},
                        {sessionUpdate: "agent_message", messageId: "a1", content: [{type: "text", text: "answer"}]},
                    ],
                }],
            };
        }
        return {};
    });
    const codex = new CodexClient(() => Promise.reject(new Error("not connected")), {agentId: "agent", launch: {engine: "codex"}});
    const initialized = {capabilities: {_meta: {codex: {sessionHistory: {version: 2, items: true, modes: ["browse", "export"]}}}}};
    const agent = {request, initialized};
    Object.assign(codex, {agent, live: () => agent});
    (codex as unknown as {set(patch: {agent: unknown}): void}).set({agent: initialized});
    await codex.open("s", "/work");
    const session = codex.state.sessions["s"]!;
    expect(session).toMatchObject({readOnly: "modelProvider", attached: false, restoring: false, error: null});
    expect(JSON.stringify(session.items)).toContain("answer");
});
