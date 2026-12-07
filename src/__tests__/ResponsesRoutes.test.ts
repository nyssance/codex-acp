import {createServer} from "node:http";
import {once} from "node:events";
import {afterEach, expect, it, vi} from "vitest";
import {ResponsesRoutes} from "../alwith/codex/responsesRoutes";
import {ResponsesProxy} from "../alwith/codex/responsesProxy";

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});
it("reuses workspace routes and replaces their readers after app-server recovery without eager authentication", async () => {
    const route = vi.spyOn(ResponsesProxy.prototype, "route").mockResolvedValue("http://127.0.0.1/route");
    vi.spyOn(ResponsesProxy.prototype, "close").mockImplementation(() => {});
    const routes = new ResponsesRoutes();
    const context = (base: string) => ({
        cwd: "/workspace",
        readConfig: vi.fn(async () => ({config: {openai_base_url: base}})),
        readAccount: vi.fn(async () => ({
            account: null,
            userId: null,
            requiresOpenaiAuth: false,
            workspaceRouting: null,
        })),
    });
    const old = context("https://old.example/v1");
    const fresh = context("https://fresh.example/v1");
    await routes.config({}, "openai", old);
    await routes.config({}, "openai", fresh);
    expect(old.readConfig).not.toHaveBeenCalled();
    expect(fresh.readConfig).not.toHaveBeenCalled();
    expect(route.mock.calls[0]![0]).toBe(route.mock.calls[1]![0]);
    const resolve = route.mock.calls[0]![0] as () => Promise<string>;
    expect(await resolve()).toBe("https://fresh.example/v1");
    expect(old.readConfig).not.toHaveBeenCalled();
    expect(fresh.readAccount).not.toHaveBeenCalled();
    routes.close();
});

it("routes external endpoints through compatibility without changing credentials or another provider", async () => {
    const route = vi.spyOn(ResponsesProxy.prototype, "route").mockResolvedValue("http://127.0.0.1/external");
    vi.spyOn(ResponsesProxy.prototype, "close").mockImplementation(() => {});
    const routes = new ResponsesRoutes();
    const config = {
        model_providers: {
            kimi: {
                name: "KIMI",
                base_url: "https://api.example/v1",
                experimental_bearer_token: "private-test-secret",
            },
            other: {name: "Other", base_url: "https://other.example/v1"},
        },
    };
    const context = {
        cwd: "/workspace",
        readConfig: vi.fn(),
        readAccount: vi.fn(),
    };
    const output = await routes.config(config, "kimi", context);
    expect(route).toHaveBeenCalledExactlyOnceWith("https://api.example/v1", undefined, false);
    expect(output).toEqual({
        model_providers: {
            ...config.model_providers,
            kimi: {
                ...config.model_providers.kimi,
                base_url: "http://127.0.0.1/external",
            },
        },
    });
    expect(config.model_providers.kimi.base_url).toBe("https://api.example/v1");
    expect(context.readAccount).not.toHaveBeenCalled();
    routes.close();
});

it("moves a gateway route onto the retained native provider without retaining source credentials", async () => {
    vi.spyOn(ResponsesProxy.prototype, "route").mockResolvedValue("http://127.0.0.1/target");
    const routes = new ResponsesRoutes();
    try {
        const result = await routes.config(
            {
                model_providers: {
                    deepseek: {
                        name: "DeepSeek",
                        base_url: "https://deepseek.example/v1",
                        experimental_bearer_token: "target-key",
                    },
                },
            },
            "deepseek",
            {cwd: "/workspace", readConfig: vi.fn(), readAccount: vi.fn()},
            "litellm",
        );
        expect(result["model_providers"]).toEqual({
            litellm: {
                name: "DeepSeek",
                base_url: "http://127.0.0.1/target",
                experimental_bearer_token: "target-key",
                requires_openai_auth: false,
            },
        });
    } finally {
        routes.close();
    }
});

it("routes a gateway through the reserved openai transport without overriding its definition", async () => {
    const route = vi.spyOn(ResponsesProxy.prototype, "route").mockResolvedValue("http://127.0.0.1/gateway");
    const routes = new ResponsesRoutes();
    try {
        const output = await routes.config(
            {
                model_providers: {
                    deepseek: {
                        name: "DeepSeek",
                        base_url: "https://gateway.test/v1",
                        experimental_bearer_token: "target-key",
                    },
                },
            },
            "deepseek",
            {cwd: "/workspace", readConfig: vi.fn(), readAccount: vi.fn()},
            "openai",
        );
        expect(output).toEqual({
            model_providers: {},
            openai_base_url: "http://127.0.0.1/gateway",
        });
        expect(route).toHaveBeenCalledWith("https://gateway.test/v1", {
            authorization: "Bearer target-key",
        }, false);
    } finally {
        routes.close();
    }
});

it("preserves provider environment authentication when a native custom provider uses an openai history", async () => {
    vi.stubEnv("PROVIDER_REVIEW_KEY", "provider-key");
    vi.stubEnv("PROVIDER_REVIEW_ORG", "provider-org");
    const route = vi.spyOn(ResponsesProxy.prototype, "route").mockResolvedValue("http://127.0.0.1/provider");
    const routes = new ResponsesRoutes();
    try {
        await routes.config(
            {
                model_providers: {
                    corp: {
                        name: "Corp",
                        base_url: "https://corp.example/v1",
                        env_key: "PROVIDER_REVIEW_KEY",
                        env_http_headers: {"x-org": "PROVIDER_REVIEW_ORG"},
                    },
                },
            },
            "corp",
            {cwd: "/workspace", readConfig: vi.fn(), readAccount: vi.fn()},
            "openai",
        );
        expect(route).toHaveBeenCalledWith("https://corp.example/v1", {
            authorization: "Bearer provider-key",
            "x-org": "provider-org",
        }, false);
    } finally {
        routes.close();
    }
});

it("rejects a missing provider key before opening an upstream route", async () => {
    vi.stubEnv("PROVIDER_REVIEW_KEY", "");
    const route = vi.spyOn(ResponsesProxy.prototype, "route");
    const routes = new ResponsesRoutes();
    try {
        await expect(
            routes.config(
                {
                    model_providers: {
                        corp: {
                            name: "Corp",
                            base_url: "https://corp.example/v1",
                            env_key: "PROVIDER_REVIEW_KEY",
                        },
                    },
                },
                "corp",
                {
                    cwd: "/workspace",
                    readConfig: vi.fn(),
                    readAccount: vi.fn(),
                },
                "openai",
            ),
        ).rejects.toThrow("PROVIDER_REVIEW_KEY");
        expect(route).not.toHaveBeenCalled();
    } finally {
        routes.close();
    }
});

const voiceRequest = {version: "v3", outputModality: "audio", transport: {type: "webrtc", sdp: "offer"}};
function voiceContext(config: Record<string, unknown> = {}, chatgpt = true): Parameters<ResponsesRoutes["realtimeStart"]>[3] {
    return {
        cwd: "/workspace",
        readConfig: vi.fn(async () => ({config})),
        readAccount: vi.fn(async () => ({
            account: chatgpt ? {type: "chatgpt" as const, email: null, planType: "plus" as const, workspaceName: null} : {type: "apiKey" as const},
            userId: null, requiresOpenaiAuth: true, workspaceRouting: null,
        })),
    };
}
it.each([
    [true, undefined, "cove"],
    [false, undefined, "marin"],
    [true, "https://api.openai.com/v1", "marin"],
    [false, "https://chatgpt.com/backend-api/codex", "cove"],
] as const)("selects the real destination's default before serialization (%s, %s)", async (chatgpt, base, voice) => {
    const routes = new ResponsesRoutes();
    try {
        const context = voiceContext(base ? {openai_base_url: base} : {}, chatgpt);
        expect(await routes.realtimeStart(voiceRequest, {}, "openai", context)).toEqual({...voiceRequest, voice});
    } finally { routes.close(); }
});
it("honors explicit, configured and updated preferences without replacing marin", async () => {
    const routes = new ResponsesRoutes();
    const config: Record<string, unknown> = {realtime: {voice: "maple"}};
    const context = voiceContext(config);
    try {
        expect(await routes.realtimeStart({...voiceRequest, voice: "marin"}, {}, "openai", context)).toEqual({...voiceRequest, voice: "marin"});
        expect(context.readConfig).not.toHaveBeenCalled();
        expect(await routes.realtimeStart(voiceRequest, {}, "openai", context)).toEqual({...voiceRequest, voice: "maple"});
        expect(await routes.realtimeStart(voiceRequest, {"realtime.voice": "cedar"}, "openai", context)).toEqual({...voiceRequest, voice: "cedar"});
        expect(await routes.realtimeStart(voiceRequest, {realtime: {voice: "marin"}}, "openai", context)).toEqual({...voiceRequest, voice: "marin"});
        config["realtime"] = {};
        expect(await routes.realtimeStart({...voiceRequest, voice: null}, {}, "openai", context)).toEqual({...voiceRequest, voice: "cove"});
    } finally { routes.close(); }
});
it("uses call overrides and gateway destinations rather than account identity", async () => {
    const routes = new ResponsesRoutes();
    try {
        const context = voiceContext();
        const config = {model_providers: {gateway: {base_url: "https://gateway.example/v1"}}};
        expect(await routes.realtimeStart(voiceRequest, config, "gateway", context)).toEqual({...voiceRequest, voice: "marin"});
        expect(await routes.realtimeStart(voiceRequest, {...config, experimental_realtime_webrtc_call_base_url: "https://chatgpt.com/backend-api/codex"}, "gateway", context)).toEqual({...voiceRequest, voice: "cove"});
        expect(context.readAccount).not.toHaveBeenCalled();
        vi.stubEnv("OPENAI_BASE_URL", "https://custom.example/v1");
        expect(await routes.realtimeStart(voiceRequest, {}, "openai", context)).toEqual({...voiceRequest, voice: "marin"});
        expect(await routes.realtimeStart(voiceRequest, {openai_base_url: "https://chatgpt.com/backend-api/codex"}, "openai", context)).toEqual({...voiceRequest, voice: "cove"});
    } finally { routes.close(); }
});
it.each([
    {...voiceRequest, version: "v1"},
    {...voiceRequest, version: "v2"},
    {...voiceRequest, transport: {type: "websocket"}},
    {...voiceRequest, transport: {type: "existingCall", callId: "rtc_test"}},
])("leaves other realtime contracts unchanged: %j", async params => {
    const routes = new ResponsesRoutes(); const context = voiceContext();
    try {
        expect(await routes.realtimeStart(params, {}, "openai", context)).toBe(params);
        expect(context.readConfig).not.toHaveBeenCalled();
        expect(context.readAccount).not.toHaveBeenCalled();
    } finally { routes.close(); }
});

it("keeps forwarded destinations and voice defaults aligned after config changes and recovery", async () => {
    const received: string[] = [];
    const server = createServer((request, response) => {
        received.push(request.url!);
        request.resume();
        response.writeHead(200, {"content-type": "application/json"}).end("{}");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test listener");
    const origin = `http://127.0.0.1:${address.port}`;
    const routes = new ResponsesRoutes();
    const config: Record<string, unknown> = {openai_base_url: `${origin}/backend-api/codex`};
    const original = voiceContext(config);
    try {
        const local = (await routes.config({}, "openai", original))["openai_base_url"] as string;
        expect(original.readConfig).not.toHaveBeenCalled();
        for (const [path, voice] of [["/backend-api/codex", "cove"], ["/v1", "marin"]]) {
            config["openai_base_url"] = `${origin}${path}`;
            expect((await routes.realtimeStart(voiceRequest, {}, "openai", original))["voice"]).toBe(voice);
            const response = await fetch(`${local}/responses`, {method: "POST", body: JSON.stringify({model: "test", input: []})});
            expect(response.status).toBe(200);
            await response.text();
            expect(received.at(-1)).toBe(`${path}/responses`);
        }
        const recovered = voiceContext({openai_base_url: `${origin}/backend-api/codex`});
        expect((await routes.config({}, "openai", recovered))["openai_base_url"]).toBe(local);
        expect((await routes.realtimeStart(voiceRequest, {}, "openai", recovered))["voice"]).toBe("cove");
        const response = await fetch(`${local}/responses`, {method: "POST", body: JSON.stringify({model: "test", input: []})});
        await response.text();
        expect(received.at(-1)).toBe("/backend-api/codex/responses");
        expect(original.readAccount).not.toHaveBeenCalled();
    } finally { routes.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
it("reuses account routing for voice defaults without retaining a previous login", async () => {
    const route = vi.spyOn(ResponsesProxy.prototype, "route").mockResolvedValue("http://127.0.0.1/route");
    const routes = new ResponsesRoutes();
    const context = voiceContext();
    try {
        await routes.config({}, "openai", context);
        expect(context.readAccount).not.toHaveBeenCalled();
        const resolve = route.mock.calls[0]![0] as () => Promise<string>;
        expect((await routes.realtimeStart(voiceRequest, {}, "openai", context))["voice"]).toBe("cove");
        expect(await resolve()).toBe("https://chatgpt.com/backend-api/codex");
        context.readAccount = voiceContext({}, false).readAccount;
        expect((await routes.realtimeStart(voiceRequest, {}, "openai", context))["voice"]).toBe("marin");
        expect(await resolve()).toBe("https://api.openai.com/v1");
    } finally { routes.close(); }
});
it("isolates provider destinations and call overrides when selecting defaults", async () => {
    const route = vi.spyOn(ResponsesProxy.prototype, "route").mockResolvedValue("http://127.0.0.1/route");
    const routes = new ResponsesRoutes();
    const context = voiceContext();
    const config = {model_providers: {api: {base_url: "https://api.example/v1"}, chat: {base_url: "https://chat.example/backend-api/codex"}}};
    try {
        for (const [provider, voice] of [["api", "marin"], ["chat", "cove"], ["api", "marin"]] as const) {
            await routes.config(config, provider, context);
            expect(route.mock.calls.at(-1)![0]).toBe(config.model_providers[provider].base_url);
            expect((await routes.realtimeStart(voiceRequest, config, provider, context))["voice"]).toBe(voice);
        }
        expect((await routes.realtimeStart(voiceRequest, {...config, experimental_realtime_webrtc_call_base_url: "https://calls.example/v1"}, "chat", context))["voice"]).toBe("marin");
        expect(context.readAccount).not.toHaveBeenCalled();
    } finally { routes.close(); }
});
