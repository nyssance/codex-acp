import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterAll, afterEach, describe, expect, it, vi} from "bun:test";
import {
    connectSession,
    codexResponse,
    sessionId,
    type PromptSession,
    createTurn,
    turnId,
    userMessageItem,
    itemStarted,
    itemCompleted,
} from "./v2-prompt-harness";
const clients: PromptSession[] = [];
afterEach(() => {
    for (const client of clients.splice(0)) client.connection.close();
});
const catalogDirectory = mkdtempSync(join(tmpdir(), "codex-acp-catalog-"));
afterAll(() => rmSync(catalogDirectory, {recursive: true, force: true}));
function catalogFile(model: string): string {
    const path = join(catalogDirectory, `${model}.json`);
    writeFileSync(
        path,
        JSON.stringify({
            models: [
                {
                    slug: model,
                    supported_reasoning_levels: [{effort: "medium", description: "Medium"}],
                    default_reasoning_level: "medium",
                },
            ],
        }),
    );
    return path;
}
const provider = (id: string, model: string) => ({
    providerId: "openai",
    apiType: "openai",
    baseUrl: `https://${id}.example/v1`,
    _meta: {
        codex: {
            id,
            mode: "catalog",
            name: id,
            modelCatalog: catalogFile(model),
        },
        alwith: {models: [{id: model, label: model}]},
    },
});
async function connect(protocolVersion: 1 | 2 = 2) {
    const client = await connectSession(protocolVersion);
    clients.push(client);
    const resumes = vi.fn(async (raw: unknown) => {
        const params = raw as Record<string, unknown>;
        return {
            ...(codexResponse("thread/resume") as object),
            model: params["model"] ?? "gpt-5",
            modelProvider: params["modelProvider"],
        };
    });
    client.setCodexResponse("thread/resume", resumes);
    const original = codexResponse("thread/resume") as {
        thread: Record<string, unknown>;
    };
    client.setCodexResponse("thread/read", async () => ({
        thread: {...original.thread, status: {type: "idle"}},
    }));
    return {client, resumes};
}
describe("ALwith session-scoped provider catalog", () => {
    it("restores the persisted gateway model without requiring a native account", async () => {
        const {client, resumes} = await connect();
        await client.request("providers/set", provider("one", "model-a"));
        const original = codexResponse("thread/resume") as {
            thread: Record<string, unknown>;
        };
        client.setCodexResponse("thread/read", async () => ({
            thread: {
                ...original.thread,
                modelProvider: "openai",
                model: "gateway:one:model-a",
            },
        }));
        client.setCodexResponse("account/read", async () => ({
            account: null,
            requiresOpenaiAuth: true,
        }));
        await client.agent.loadSession({
            sessionId,
            cwd: "/workspace",
            mcpServers: [],
        });
        expect(resumes).toHaveBeenLastCalledWith(
            expect.objectContaining({
                modelProvider: "openai",
                model: "gateway:one:model-a",
            }),
        );
    });
    it("passes the persisted native model when restoring a catalog session", async () => {
        const {client, resumes} = await connect();
        await client.request("providers/set", provider("one", "model-a"));
        const original = codexResponse("thread/resume") as {
            thread: Record<string, unknown>;
        };
        client.setCodexResponse("thread/read", async () => ({
            thread: {
                ...original.thread,
                modelProvider: "openai",
                model: "gpt-5",
            },
        }));
        await client.agent.loadSession({
            sessionId,
            cwd: "/workspace",
            mcpServers: [],
        });
        expect(resumes).toHaveBeenLastCalledWith(
            expect.objectContaining({
                modelProvider: "openai",
                model: "native:gpt-5",
            }),
        );
    });
    it("registers multiple gateways without restarting or rerouting native sessions", async () => {
        const {client, resumes} = await connect();
        await client.request("providers/set", provider("one", "model-a"));
        await client.request("providers/set", provider("two", "model-b"));
        const response = await client.request("providers/list", {});
        expect(response.providers[0]._meta.codex.gateways.map((gateway: {id: string}) => gateway.id)).toEqual(["one", "two"]);
        expect(client.agent.getSessionState(sessionId).availableModels.map(model => model.id)).toEqual([
            "gpt-5",
            "gateway:one:model-a",
            "gateway:two:model-b",
        ]);
        expect(resumes).not.toHaveBeenCalled();
    });
    it("starts a session on the provider of its initial model option, and skips a stale one", async () => {
        const {client, resumes} = await connect();
        await client.request("providers/set", provider("one", "model-a"));
        const starts: Array<Record<string, unknown>> = [];
        client.setCodexResponse("thread/start", async (raw: unknown) => {
            starts.push(raw as Record<string, unknown>);
            return codexResponse("thread/start");
        });
        const cwd = process.cwd();
        await client.request("session/new", {
            cwd,
            configOptions: [{configId: "model", type: "id", value: "gateway:one:model-a"}],
        });
        expect(starts[0]).toMatchObject({model: "gateway:one:model-a"});
        await client.request("session/new", {
            cwd,
            configOptions: [{configId: "model", type: "id", value: "gateway:gone:model-x"}],
        });
        expect(starts[1]?.["model"]).not.toBe("gateway:gone:model-x");
        expect(resumes).not.toHaveBeenCalled();
    });
    it("does not fail a catalog change with the failure of the change before it", async () => {
        const {client, resumes} = await connect();
        await client.request("providers/set", provider("one", "model-a"));
        await client.request("session/set_config_option", {sessionId, configId: "model", type: "id", value: "gateway:one:model-a"});
        let failRebind: ((error: Error) => void) | null = null;
        resumes.mockImplementationOnce(() => new Promise((_resolve, reject) => {
            failRebind = reject;
        }));
        const moved = provider("one", "model-a");
        moved.baseUrl = "https://moved.example/v1";
        const first = client.request("providers/set", moved);
        await vi.waitFor(() => expect(failRebind).not.toBeNull());
        const second = client.request("providers/set", provider("two", "model-b"));
        await client.waitForNotifications();
        failRebind!(new Error("Gateway unavailable"));
        await expect(first).rejects.toThrow();
        await expect(second).resolves.toEqual({});
        expect(client.agent.getSessionState(sessionId).availableModels.map(model => model.id)).toContain("gateway:two:model-b");
    });
    it("moves only the logical route and persists the full selection with a fixed native provider", async () => {
        const {client, resumes} = await connect();
        await client.request("providers/set", provider("one", "model-a"));
        await client.request("session/set_config_option", {
            sessionId,
            configId: "model",
            type: "id",
            value: "gateway:one:model-a",
        });
        expect(resumes).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                threadId: sessionId,
                model: "gateway:one:model-a",
                modelProvider: "openai",
                config: expect.objectContaining({
                    openai_base_url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/),
                }),
            }),
        );
        // The gateway's endpoint and credential are the proxy's, never the thread's.
        expect((resumes.mock.calls[0]![0] as {config: Record<string, unknown>}).config).not.toHaveProperty("model_providers");
        expect(client.agent.getSessionState(sessionId).currentModelId).toBe("gateway:one:model-a[medium]");
        await client.request("session/set_config_option", {
            sessionId,
            configId: "model",
            type: "id",
            value: "gpt-5",
        });
        // The thread took the catalog with the first selection; from then on a selection is the model of the next turn.
        expect(resumes).toHaveBeenCalledTimes(1);
        expect(client.agent.getSessionState(sessionId).currentModelId).toBe("gpt-5[medium]");
    });
    it("rebuilds the connection when native resume ignores a provider switch", async () => {
        const {client, resumes} = await connect();
        await client.request("providers/set", provider("one", "model-a"));
        resumes.mockResolvedValueOnce({
            ...(codexResponse("thread/resume") as object),
            model: "gpt-5",
            modelProvider: "openai",
        });
        const replace = vi.spyOn(client.agent as any, "replaceProviderConnection").mockResolvedValue(undefined);
        await client.request("session/set_config_option", {
            sessionId,
            configId: "model",
            type: "id",
            value: "gateway:one:model-a",
        });
        expect(replace).toHaveBeenCalledExactlyOnceWith(expect.any(Function), new Map([[sessionId, "gateway:one:model-a"]]));
        expect(client.agent.getSessionState(sessionId).currentModelId).toBe("gateway:one:model-a[medium]");
    });
    it("rolls back a failed switch and keeps the previous selection", async () => {
        const {client, resumes} = await connect();
        await client.request("providers/set", provider("one", "model-a"));
        resumes.mockRejectedValueOnce(new Error("Gateway unavailable"));
        await expect(
            client.request("session/set_config_option", {
                sessionId,
                configId: "model",
                type: "id",
                value: "gateway:one:model-a",
            }),
        ).rejects.toThrow("Gateway unavailable");
        expect(resumes).toHaveBeenCalledTimes(2);
        expect(resumes).toHaveBeenLastCalledWith(
            expect.objectContaining({
                model: "native:gpt-5",
                modelProvider: "openai",
            }),
        );
        expect(client.agent.getSessionState(sessionId).currentModelId).toBe("gpt-5[medium]");
    });
});

it.each([1, 2] as const)("keeps the native model identity when providers initialize after the session (v%s)", async protocol => {
    const {client, resumes} = await connect(protocol);
    await client.request("providers/set", provider("one", "model-a"));
    const prompt = client.sendPrompt([{type: "text", text: "Hello"}]);
    await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
    expect(client.turnStartParams[0]?.["model"]).toBe("gpt-5");
    expect(resumes).not.toHaveBeenCalled();
    const clientId = client.turnStartParams[0]?.["clientUserMessageId"];
    const item = userMessageItem(typeof clientId === "string" ? clientId : null, "Hello");
    client.emit(itemStarted(item));
    client.emit(itemCompleted(item));
    client.emit({
        method: "turn/completed",
        params: {
            threadId: sessionId,
            turn: createTurn("completed", turnId),
        },
    });
    await prompt;
    await client.promptRunFinished();
});

it("switches gateway by model alone, without reloading the thread", async () => {
    const {client, resumes} = await connect();
    await client.request("providers/set", provider("one", "model-a"));
    await client.request("providers/set", provider("two", "model-b"));
    const original = codexResponse("thread/resume") as {
        thread: Record<string, unknown>;
    };
    client.setCodexResponse("thread/read", async () => ({
        thread: {
            ...original.thread,
            modelProvider: "openai",
            model: "gateway:one:model-a",
            status: {type: "idle"},
        },
    }));
    await client.agent.loadSession({
        sessionId,
        cwd: "/workspace",
        mcpServers: [],
    });
    const loaded = resumes.mock.calls.length;
    await client.request("session/set_config_option", {
        sessionId,
        configId: "model",
        type: "id",
        value: "gateway:two:model-b",
    });
    expect(resumes).toHaveBeenCalledTimes(loaded);
    expect(client.agent.getSessionState(sessionId).currentModelId).toBe("gateway:two:model-b[medium]");
    const prompt = client.sendPrompt([{type: "text", text: "Continue"}]);
    await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
    expect(client.turnStartParams[0]?.["model"]).toBe("gateway:two:model-b");
    const clientId = client.turnStartParams[0]?.["clientUserMessageId"];
    const item = userMessageItem(typeof clientId === "string" ? clientId : null, "Continue");
    client.emit(itemStarted(item));
    client.emit(itemCompleted(item));
    client.emit({
        method: "turn/completed",
        params: {
            threadId: sessionId,
            turn: createTurn("completed", turnId),
        },
    });
    await prompt;
    await client.promptRunFinished();
});

it.each([1, 2] as const)("restores and sends native catalog history after removing the last unused gateway (v%s)", async protocol => {
    const {client, resumes} = await connect(protocol);
    await client.request("providers/set", provider("one", "model-a"));
    const original = codexResponse("thread/resume") as {
        thread: Record<string, unknown>;
    };
    client.setCodexResponse("thread/read", async () => ({
        thread: {
            ...original.thread,
            model: "native:gpt-5",
            modelProvider: "openai",
        },
    }));
    await client.agent.loadSession({
        sessionId,
        cwd: "/workspace",
        mcpServers: [],
    });
    await client.request("providers/disable", {providerId: "openai"});
    await client.agent.loadSession({
        sessionId,
        cwd: "/workspace",
        mcpServers: [],
    });
    expect(resumes).toHaveBeenLastCalledWith(
        expect.objectContaining({
            modelProvider: "openai",
            model: "native:gpt-5",
            config: expect.objectContaining({
                model_catalog_json: expect.any(String),
            }),
        }),
    );
    const prompt = client.sendPrompt([{type: "text", text: "Continue"}]);
    await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
    expect(client.turnStartParams[0]?.["model"]).toBe("native:gpt-5");
    const clientId = client.turnStartParams[0]?.["clientUserMessageId"];
    const item = userMessageItem(typeof clientId === "string" ? clientId : null, "Continue");
    client.emit(itemStarted(item));
    client.emit(itemCompleted(item));
    client.emit({
        method: "turn/completed",
        params: {
            threadId: sessionId,
            turn: createTurn("completed", turnId),
        },
    });
    await prompt;
    await client.promptRunFinished();
});

it("does not continue a thread that Codex recorded on another provider", async () => {
    const {client, resumes} = await connect();
    await client.request("providers/set", provider("one", "model-a"));
    const refusal = "This chat uses model provider “one”, which is no longer configured. Restore this provider configuration to continue.";
    resumes.mockImplementation(async () => {
        throw new Error(refusal);
    });
    await expect(client.agent.loadSession({sessionId, cwd: "/workspace", mcpServers: []})).rejects.toThrow();
    // One attempt on the provider Codex runs on; nothing stands in for the recorded one.
    expect(resumes).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({modelProvider: "openai"}));
});

describe("ALwith providers/set validation", () => {
    const invalid = async (change: (request: ReturnType<typeof provider>) => unknown) => {
        const {client} = await connect();
        const request = provider("one", "model-a");
        const changed = change(request) ?? request;
        await expect(client.request("providers/set", changed)).rejects.toThrow();
        const listed = (await client.request("providers/list", {})) as {
            providers: Array<{_meta?: unknown}>;
        };
        expect(listed.providers[0]!._meta).toBeUndefined();
    };

    it("rejects a gateway without an id", () =>
        invalid(request => {
            delete (request._meta.codex as {id?: string}).id;
        }));

    it("rejects a gateway without a name", () =>
        invalid(request => {
            delete (request._meta.codex as {name?: string}).name;
        }));

    it("rejects an Anthropic gateway without an API key", () => invalid(request => ({...request, apiType: "anthropic"})));

    it("rejects a protocol the adapter cannot translate", () => invalid(request => ({...request, apiType: "vertex"})));

    it("registers an Anthropic gateway that carries its API key", async () => {
        const {client} = await connect();
        const request = provider("claude", "model-a");
        await client.request("providers/set", {...request, apiType: "anthropic", _meta: {...request._meta, codex: {...request._meta.codex, bearerToken: "sk-ant-test"}}});
        const listed = (await client.request("providers/list", {})) as {providers: Array<{supported: string[]; _meta?: {codex?: {gateway?: {id: string}}}}>};
        expect(listed.providers[0]!.supported).toEqual(["openai", "anthropic"]);
        expect(listed.providers[0]!._meta?.codex?.gateway?.id).toBe("claude");
    });

    it("registers a Claude login gateway that names its login file and carries no key", async () => {
        const login = {"X-Alwith-Anthropic-Auth-Mode": "oauth", "X-Alwith-Anthropic-Login": "%2Ftmp%2Fclaude-login.json"};
        await invalid(request => ({...request, apiType: "anthropic", headers: {"X-Alwith-Anthropic-Auth-Mode": "oauth"}}));
        await invalid(request => ({...request, apiType: "anthropic", headers: login, _meta: {...request._meta, codex: {...request._meta.codex, bearerToken: "sk-ant-test"}}}));
        await invalid(request => ({...request, headers: login}));
        const {client} = await connect();
        await client.request("providers/set", {...provider("claude", "model-a"), apiType: "anthropic", headers: login});
        const listed = (await client.request("providers/list", {})) as {providers: Array<{_meta?: {codex?: {gateway?: {id: string}}}}>};
        expect(listed.providers[0]!._meta?.codex?.gateway?.id).toBe("claude");
    });

    it("rejects a model without a label", () =>
        invalid(request => ({
            ...request,
            _meta: {...request._meta, alwith: {models: [{id: "model-a"}]}},
        })));

    it("rejects a model that neither the catalog file nor Codex describes", () =>
        invalid(request => ({
            ...request,
            _meta: {
                ...request._meta,
                alwith: {models: [{id: "unknown-model", label: "Unknown"}]},
            },
        })));

    it("rejects a catalog entry without a slug", () =>
        invalid(request => {
            const path = join(catalogDirectory, "bad.json");
            writeFileSync(path, JSON.stringify({models: [{supported_reasoning_levels: []}]}));
            request._meta.codex.modelCatalog = path;
        }));
});
