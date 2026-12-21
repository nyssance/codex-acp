import {describe, expect, it, vi} from "bun:test";
import type {CodexAppServerClient, CodexConnectionEvent} from "../CodexAppServerClient";
import {AlwithExtensions, objectParams} from "../alwith/Extensions";

function peer() {
    const listeners = new Set<(event: CodexConnectionEvent) => void>();
    const lost = new Set<() => void>();
    const sendRequest = vi.fn().mockResolvedValue({data: []});
    const client = {
        connection: {sendRequest},
        threadRead: (params: unknown) => sendRequest("thread/read", params),
        threadTurnsList: (params: unknown) => sendRequest("thread/turns/list", params),
        connectionLoss: {
            onLost: (fn: () => void) => {
                lost.add(fn);
                return () => lost.delete(fn);
            },
        },
        onClientTransportEvent: (fn: (event: CodexConnectionEvent) => void) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
        },
    } as unknown as CodexAppServerClient;
    return {client, sendRequest, listeners, lost};
}

describe("ALwith extensions on the upstream connection", () => {
    it("forwards catalog requests to the existing app-server", async () => {
        const upstream = peer();
        const notify = vi.fn().mockResolvedValue(undefined);
        const extensions = new AlwithExtensions(
            () => upstream.client,
            notify,
            () => false,
            async () => [],
        );
        await extensions.request("_codex/skills_list", {cwds: ["/work"]});
        expect(upstream.sendRequest).toHaveBeenCalledWith("skills/list", {
            cwds: ["/work"],
        });
        await extensions.request("_codex/account_read", {});
        expect(upstream.sendRequest).toHaveBeenLastCalledWith("account/read", {
            refreshToken: false,
        });
        expect(notify).not.toHaveBeenCalled();
    });

    it("forwards reset credits and redemption outcomes from the existing app-server", async () => {
        const upstream = peer();
        const extensions = new AlwithExtensions(() => upstream.client, vi.fn(), () => false, async () => []);
        const usage = {rateLimitResetCredits: {availableCount: 1, credits: null}};
        upstream.sendRequest.mockResolvedValueOnce(usage).mockResolvedValueOnce({outcome: "alreadyRedeemed"});
        await expect(extensions.request("_codex/rate_limits", {})).resolves.toBe(usage);
        const params = {idempotencyKey: "one-attempt", creditId: "credit-1"};
        await expect(extensions.request("_codex/rate_limit_reset_credit_consume", params)).resolves.toEqual({outcome: "alreadyRedeemed"});
        expect(upstream.sendRequest).toHaveBeenLastCalledWith("account/rateLimitResetCredit/consume", params);
    });

    it("validates host authentication requests and preserves actionable failures", async () => {
        const upstream = peer();
        upstream.client.accountRead = vi.fn().mockRejectedValue(new Error("Workspace routing unavailable"));
        const extensions = new AlwithExtensions(() => upstream.client, vi.fn(), () => false, async () => []);
        await expect(extensions.request("_codex/plugin_service_auth", {refreshToken: "yes"})).rejects.toThrow("boolean");
        await expect(extensions.request("_codex/plugin_service_auth", {})).rejects.toMatchObject({code: -32000, message: "Workspace routing unavailable"});
    });

    it("rejects aborted requests before contacting Codex", async () => {
        const upstream = peer();
        const extensions = new AlwithExtensions(
            () => upstream.client,
            vi.fn(),
            () => false,
            async () => [],
        );
        await expect(extensions.request("_codex/skills_list", {}, AbortSignal.abort())).rejects.toThrow();
        expect(upstream.sendRequest).not.toHaveBeenCalled();
    });

    it("preserves the history_busy error contract during an accepted prompt", async () => {
        const upstream = peer();
        const extensions = new AlwithExtensions(
            () => upstream.client,
            vi.fn(),
            () => true,
            async () => [],
        );
        await expect(
            extensions.request("_codex/session_history", {
                sessionId: "one",
                mode: "export",
            }),
        ).rejects.toMatchObject({
            data: {reason: "history_busy", retryable: true},
        });
        expect(upstream.sendRequest).not.toHaveBeenCalled();
    });

    it("reads a smaller page from the same position when a page exceeds maxBytes", async () => {
        const upstream = peer();
        const thread = {
            id: "one",
            cwd: "/work",
            name: "Title",
            preview: "",
            createdAt: 1,
            updatedAt: 2,
            forkedFromId: null,
            status: {type: "idle"},
        };
        const turn = (id: string, message = "x".repeat(40)) => ({
            id,
            status: "failed",
            error: {
                message,
                codexErrorInfo: null,
                additionalDetails: null,
            },
            startedAt: 1,
            completedAt: 2,
            durationMs: 1,
            itemsView: "summary",
            items: [],
        });
        const limits: number[] = [];
        upstream.sendRequest.mockImplementation(async (method: string, params: {limit: number}) => {
            if (method === "thread/read") return {thread};
            limits.push(params.limit);
            return {
                data: Array.from({length: params.limit}, (_, i) => turn(`t${i}`)),
                nextCursor: "next",
            };
        });
        const extensions = new AlwithExtensions(
            () => upstream.client,
            vi.fn(),
            () => false,
            async () => [],
        );
        const page = (await extensions.request("_codex/session_history", {
            sessionId: "one",
            limit: 8,
            maxBytes: 1700,
        })) as {turns: unknown[]; nextCursor: string | null};
        expect(limits).toEqual([8, 4, 2]);
        expect(page.turns).toHaveLength(2);
        expect(page.nextCursor).not.toBeNull();
        upstream.sendRequest.mockImplementation(async (method: string) =>
            method === "thread/read" ? {thread} : {data: [turn("t0", "x".repeat(1024))], nextCursor: null},
        );
        await expect(
            extensions.request("_codex/session_history", {
                sessionId: "one",
                limit: 8,
                maxBytes: 1024,
            }),
        ).rejects.toMatchObject({
            data: {reason: "history_page_too_large", retryable: false},
        });
    });

    it("announces the cursor before each turn that starts with a visible user message, except the first", async () => {
        const upstream = peer();
        const thread = {id: "one", cwd: "/work", name: null, preview: "", createdAt: 1, updatedAt: 2, forkedFromId: null, status: {type: "idle"}};
        const turn = (id: string, items: object[]) => ({
            id, status: "completed", error: null, startedAt: 1, completedAt: 2, durationMs: 1, itemsView: "summary", items,
        });
        const message = (id: string, hidden = false) => ({type: "userMessage", id, hidden});
        upstream.sendRequest.mockImplementation(async (method: string) =>
            method === "thread/read"
                ? {thread}
                : {
                      data: [
                          turn("t3", [message("m3")]),
                          turn("t2", [message("m2", true)]),
                          turn("t1", [{type: "contextCompaction", id: "c1"}]),
                          turn("t0", [message("m0")]),
                      ],
                      nextCursor: null,
                  },
        );
        const extensions = new AlwithExtensions(
            () => upstream.client,
            vi.fn(),
            () => false,
            async item =>
                item.type === "userMessage" && !(item as unknown as {hidden: boolean}).hidden
                    ? [{sessionUpdate: "user_message", messageId: item.id, content: []}]
                    : [],
        );
        const page = (await extensions.request("_codex/session_history", {sessionId: "one", sortDirection: "desc"})) as {
            turns: Array<{turnId: string; updates: unknown[]}>;
        };
        expect(page.turns.map(({turnId, updates}) => [turnId, updates])).toEqual([
            [
                "t3",
                [
                    {
                        sessionUpdate: "cursor_update",
                        cursorId: "before:t3",
                        capabilities: {fork: {}},
                        anchor: {type: "user_message", messageId: "m3", position: "before"},
                    },
                ],
            ],
            ["t2", []],
            ["t1", []],
            ["t0", []],
        ]);
    });

    it("does not report a plugin write as success when configuration overrides it", async () => {
        const upstream = peer();
        upstream.sendRequest.mockResolvedValue({status: "okOverridden"});
        const notify = vi.fn();
        const extensions = new AlwithExtensions(
            () => upstream.client,
            notify,
            () => false,
            async () => [],
        );
        await expect(
            extensions.request("_codex/plugin_set_enabled", {
                pluginId: "plug",
                enabled: true,
            }),
        ).rejects.toThrow("overridden");
        expect(notify).not.toHaveBeenCalled();
    });

    it("rejects enabling a remote plugin, which ChatGPT owns", async () => {
        const upstream = peer();
        const notify = vi.fn();
        const extensions = new AlwithExtensions(() => upstream.client, notify, () => false, async () => []);
        await expect(
            extensions.request("_codex/plugin_set_enabled", {pluginId: "plug", enabled: true, remotePluginId: "remote"}),
        ).rejects.toThrow("Remote plugins are enabled in ChatGPT");
        expect(upstream.sendRequest).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
    });

    it("rebinds notifications once and removes listeners from the dead process", async () => {
        const first = peer();
        const second = peer();
        let current = first.client;
        const notify = vi.fn().mockResolvedValue(undefined);
        const extensions = new AlwithExtensions(
            () => current,
            notify,
            () => false,
            async () => [],
        );
        extensions.observe();
        extensions.observe();
        expect(first.listeners.size).toBe(1);
        current = second.client;
        extensions.observe();
        expect(first.listeners.size).toBe(0);
        expect(first.lost.size).toBe(0);
        const event = {
            eventType: "notification",
            method: "skills/changed",
            params: {},
        } as CodexConnectionEvent;
        for (const listener of second.listeners) listener(event);
        expect(notify).toHaveBeenCalledExactlyOnceWith("_codex/skills_changed", {});
        for (const listener of second.lost) listener();
        expect(second.listeners.size).toBe(0);
    });

    it("rejects non-object extension payloads", () => {
        for (const value of [null, [], 42, "invalid"]) expect(() => objectParams(value)).toThrow();
        expect(objectParams(undefined)).toEqual({});
    });
});
