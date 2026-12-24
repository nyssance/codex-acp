import {describe, expect, it, vi} from "vitest";
import {
    createCodexMockTestFixture,
    createTestModel,
    deferred,
    stubGatewayModelListing,
    mockPromptTurn,
    type CodexMockTestFixture,
    type MethodCallEvent,
} from "../acp-test-utils";
import {
    accountFromUpdated,
    agentConfiguredProviderStatus,
    configuredProviderAuthState,
} from "../../AuthStatusMeta";
import {ModelId} from "../../ModelId";
import {methods, PROTOCOL_VERSION, RequestError, type AuthStatusResponse} from "@agentclientprotocol/sdk/unstable";
import type {Account, Config, ConfigReadResponse, GetAccountResponse} from "../../app-server/v2";

const CHAT_GPT_PLUS: AuthStatusResponse = {
    state: "authenticated",
    accounts: [{label: "ChatGPT Plus", active: true, email: "user@example.com"}],
};
const SIGNED_OUT: AuthStatusResponse = {state: "unauthenticated"};

function authStatusUpdates(fixture: CodexMockTestFixture): AuthStatusResponse[] {
    return fixture.getAcpConnectionEvents([])
        .filter((event: MethodCallEvent) => event.method === "notify" && event.args[0] === methods.client.auth.statusUpdate)
        .map((event: MethodCallEvent) => event.args[1] as AuthStatusResponse);
}
const standardUpdates = authStatusUpdates;

function mockAccount(fixture: CodexMockTestFixture, account: Account | null) {
    return vi.spyOn(fixture.getCodexAcpClient(), "getAccount").mockResolvedValue({
        userId: null,
        workspaceRouting: null,
        account,
        requiresOpenaiAuth: account === null,
    });
}

/** Waits for the fire-and-forget publishes of `initialize` and `account/updated`. */
async function awaitAuthStatusUpdates(fixture: CodexMockTestFixture, count: number): Promise<AuthStatusResponse[]> {
    await vi.waitFor(() => expect(authStatusUpdates(fixture)).toHaveLength(count));
    return authStatusUpdates(fixture);
}

/**
 * Lets every already-scheduled callback run, so that "nothing was pushed" is a
 * verdict and not a race. Once its source is mocked, the identity read is a
 * fixed, short chain of scheduled work.
 */
async function drainScheduledWork(): Promise<void> {
    for (let round = 0; round < 5; round += 1) {
        await new Promise<void>(resolve => setImmediate(resolve));
    }
}

/** `initialize`, plus the first push it starts. */
async function initializeAndAwaitFirstPush(fixture: CodexMockTestFixture): Promise<AuthStatusResponse> {
    await fixture.getCodexAcpAgent().initialize({protocolVersion: PROTOCOL_VERSION});
    const [first] = await awaitAuthStatusUpdates(fixture, 1);
    return first!;
}

/** A session whose prompts complete immediately, to exercise turn boundaries. */
async function createPromptableSession(fixture: CodexMockTestFixture): Promise<string> {
    const agent = fixture.getCodexAcpAgent();
    const client = fixture.getCodexAcpClient();
    const model = createTestModel();
    vi.spyOn(client, "readAuthRequirement").mockResolvedValue({required: false, account: null});
    vi.spyOn(client, "listSkills").mockResolvedValue({data: []});
    vi.spyOn(client, "newSession").mockResolvedValue({
        sessionId: "turn-session",
        currentModelId: ModelId.create(model.id, model.defaultReasoningEffort).toString(),
        models: [model],
        collaborationMode: "default",
        additionalDirectories: [],
    });
    const session = await agent.newSession({cwd: "/workspace", mcpServers: []});
    mockPromptTurn(fixture, session.sessionId);
    return session.sessionId;
}

/** The `gateway` auth method: agent-owned gateway authentication. */
function gatewayAuthRequest(providerName: string) {
    return {
        methodId: "gateway",
        _meta: {
            gateway: {
                baseUrl: "https://gateway.example.com/v1",
                providerName,
            },
        },
    };
}

stubGatewayModelListing(["model-id"]);

describe("ACP auth/status", () => {
    it.each([
        [{env_key: "ACP_TEST_PROVIDER_KEY"}, "authenticated"],
        [{env_key: "ACP_TEST_EMPTY_KEY"}, "unauthenticated"],
        [{env_http_headers: {Authorization: "ACP_TEST_PROVIDER_KEY"}}, "authenticated"],
        [{experimental_bearer_token: "configured"}, "authenticated"],
        [{auth: {command: "get-token"}}, "unknown"],
        [{http_headers: {"X-Custom-Header": "opaque"}}, "unknown"],
        [{base_url: "http://localhost:8000/proxy/opaque/v1"}, "unknown"],
        [{requires_openai_auth: true}, null],
    ] as const)("uses the credential source of a custom provider with %o", (config, state) => {
        expect(configuredProviderAuthState("custom", config, {ACP_TEST_PROVIDER_KEY: "configured", ACP_TEST_EMPTY_KEY: ""})).toBe(state);
    });

    it("returns unknown during the initial read, then publishes only changed snapshots", async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        const first = deferred<GetAccountResponse>();
        const account = {type: "chatgpt", email: "me@example.com", workspaceName: "Work", planType: "plus"} as const;
        const read = mockAccount(fixture, account).mockImplementationOnce(() => first.promise);
        await agent.initialize({protocolVersion: PROTOCOL_VERSION});
        await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
        const queries = await Promise.all([agent.authStatus(), agent.authStatus()]);
        expect(queries).toEqual([{state: "unknown"}, {state: "unknown"}]);
        first.resolve({account, requiresOpenaiAuth: true, userId: "internal-id-not-for-display", workspaceRouting: null});

        const signedIn = {state: "authenticated", accounts: [{label: "ChatGPT Plus", active: true, email: account.email, organization: "Work"}]};
        await vi.waitFor(() => expect(standardUpdates(fixture)).toEqual([signedIn]));
        expect(read).toHaveBeenCalledOnce();
        expect(await agent.authStatus()).toEqual(signedIn);
        await drainScheduledWork();
        expect(standardUpdates(fixture)).toEqual([signedIn]);

        // A workspace switch changes only the standard snapshot, not the legacy one.
        read.mockResolvedValue({account: {...account, workspaceName: "Personal"}, requiresOpenaiAuth: true, userId: null, workspaceRouting: null});
        fixture.sendServerNotification({method: "account/updated", params: {authMode: "chatgpt", planType: "plus", reason: null}});
        await vi.waitFor(() => expect(standardUpdates(fixture).at(-1)).toMatchObject({accounts: [{organization: "Personal"}]}));
    });

    it.each([true, false])("publishes only what overlapping status responses missed (last response delivered: %s)", async delivered => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        const read = mockAccount(fixture, {type: "apiKey"});
        await initializeAndAwaitFirstPush(fixture);
        fixture.clearAcpConnectionDump();
        const writes: ((success: boolean) => void)[] = [];
        await agent.authStatus(undefined, done => writes.push(done));
        read.mockResolvedValue({workspaceRouting: null, account: null, requiresOpenaiAuth: true, userId: null});
        fixture.sendServerNotification({method: "account/updated", params: {authMode: null, planType: null, reason: null}});
        const signedOut = await agent.authStatus(undefined, done => writes.push(done));
        writes[0]!(true);
        expect(standardUpdates(fixture)).toEqual([]);
        writes[1]!(delivered);
        expect(standardUpdates(fixture)).toEqual(delivered ? [] : [signedOut]);
    });

    it("keeps a newer sign-out when a status refresh returns an older account", async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        const key: GetAccountResponse = {account: {type: "apiKey"}, requiresOpenaiAuth: true, userId: null, workspaceRouting: null};
        const read = vi.spyOn(fixture.getCodexAcpClient(), "getAccount").mockResolvedValue(key);
        await initializeAndAwaitFirstPush(fixture);
        const slow = deferred<GetAccountResponse>();
        read.mockImplementationOnce(() => slow.promise);
        const status = agent.authStatus();
        await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
        fixture.sendServerNotification({method: "account/updated", params: {authMode: null, planType: null, reason: null}});
        slow.resolve(key);
        expect(await status).toEqual({state: "unauthenticated"});
        await drainScheduledWork();
        expect(standardUpdates(fixture)).toEqual([
            {state: "authenticated", accounts: [{label: "OpenAI API key", active: true}]},
            {state: "unauthenticated"},
        ]);
    });

    it("distinguishes an unavailable read, a rejected login and a provider that needs no login", async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        const read = vi.spyOn(fixture.getCodexAcpClient(), "getAccount").mockRejectedValue(new Error("unavailable"));
        await agent.initialize({protocolVersion: PROTOCOL_VERSION});
        await drainScheduledWork();
        read.mockRejectedValueOnce(RequestError.authRequired());
        expect(await agent.authStatus()).toEqual({state: "unauthenticated"});
        await vi.waitFor(() => expect(standardUpdates(fixture)).toEqual([{state: "unauthenticated"}]));
        read.mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: false, workspaceRouting: null});
        expect(await agent.authStatus()).toEqual({state: "not_required"});
        await vi.waitFor(() => expect(standardUpdates(fixture).at(-1)).toEqual({state: "not_required"}));
    });

    it("replaces a cached account with unknown on a slow or failed check and republishes it on recovery", async () => {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        const account: GetAccountResponse = {account: {type: "apiKey"}, userId: null, requiresOpenaiAuth: true, workspaceRouting: null};
        const read = vi.spyOn(fixture.getCodexAcpClient(), "getAccount").mockResolvedValue(account);
        await initializeAndAwaitFirstPush(fixture);
        const slow = deferred<GetAccountResponse>();
        read.mockImplementationOnce(() => slow.promise);
        expect(await agent.authStatus()).toEqual({state: "unknown"});
        slow.resolve(account);
        await vi.waitFor(() => expect(standardUpdates(fixture).at(-1)).toMatchObject({state: "authenticated"}));
        read.mockRejectedValueOnce(new Error("unavailable"));
        expect(await agent.authStatus()).toEqual({state: "unknown"});
        expect(await agent.authStatus()).toMatchObject({state: "authenticated"});
        expect(standardUpdates(fixture).map(snapshot => snapshot.state)).toEqual([
            "authenticated", "unknown", "authenticated", "unknown", "authenticated",
        ]);
    });
});

describe("auth/status_update", () => {
    describe("Central provider display", () => {
        const centralStatus: AuthStatusResponse = {state: "authenticated", accounts: [{label: "JetBrains Air Gateway", active: true}]};

        function providerConfig(provider: string, name = "Any display name", baseUrl?: string): ConfigReadResponse {
            return {
                config: {
                    model_provider: provider,
                    model_providers: {
                        [provider.trim()]: {name, ...(baseUrl ? {base_url: baseUrl} : {})},
                        unused: {name: "wire", base_url: "https://example.invalid/unused"},
                    },
                } as unknown as Config,
                origins: {},
                layers: null,
            };
        }

        it.each([
            ["wire", "Custom name", undefined],
            ["WIRE", "wire", "https://example.invalid/other-backend"],
            ["  WiRe  ", "JetBrains Central CLI proxy", "http://127.0.0.1:12345/wire/redacted/codex/openai/v1"],
        ])("uses active ID %j independently of name and URL", async (provider, name, baseUrl) => {
            const fixture = createCodexMockTestFixture();
            const configRead = vi.spyOn(fixture.getCodexAppServerClient(), "configRead")
                .mockResolvedValue(providerConfig(provider!, name!, baseUrl));
            const accountRead = mockAccount(fixture, {
                type: "chatgpt",
                workspaceName: null,
                email: "unused@example.com",
                planType: "plus",
            });
            expect(await initializeAndAwaitFirstPush(fixture)).toEqual(centralStatus);
            expect(configRead).toHaveBeenCalledWith({includeLayers: false});
            expect(accountRead).not.toHaveBeenCalled();
            expect(JSON.stringify(authStatusUpdates(fixture))).not.toContain("redacted");
        });

        it("retains ordinary provider display even when its friendly name is wire", async () => {
            const fixture = createCodexMockTestFixture();
            vi.spyOn(fixture.getCodexAppServerClient(), "configRead").mockResolvedValue(providerConfig("another", "wire"));
            expect(await initializeAndAwaitFirstPush(fixture)).toEqual({state: "authenticated", accounts: [{label: "Custom model gateway", active: true, description: "another"}]});
        });

        it("preserves launch ID priority over a Central entry in config", async () => {
            const fixture = createCodexMockTestFixture();
            const configRead = vi.spyOn(fixture.getCodexAppServerClient(), "configRead").mockResolvedValue(providerConfig("wire"));
            vi.spyOn(fixture.getCodexAcpClient(), "getModelProvider").mockReturnValue("openai");
            mockAccount(fixture, {
                type: "chatgpt",
                workspaceName: null,
                email: "user@example.com",
                planType: "plus",
            });
            expect(await initializeAndAwaitFirstPush(fixture)).toEqual(CHAT_GPT_PLUS);
            expect(configRead).not.toHaveBeenCalled();
        });

        it("uses the same display for session creation and suppresses account-event duplicates", async () => {
            const fixture = createCodexMockTestFixture();
            const client = fixture.getCodexAcpClient();
            const modelProvider = vi.spyOn(client, "getModelProvider").mockReturnValue("wire");
            expect(await initializeAndAwaitFirstPush(fixture)).toEqual(centralStatus);
            await createPromptableSession(fixture);
            fixture.getCodexAcpAgent().handleAccountUpdated({authMode: "chatgpt", planType: "pro", reason: null});
            await drainScheduledWork();
            expect(authStatusUpdates(fixture)).toEqual([centralStatus]);
            modelProvider.mockReturnValue("another");
            await createPromptableSession(fixture);
            expect(authStatusUpdates(fixture).at(-1)).toEqual({state: "authenticated", accounts: [{label: "Custom model gateway", active: true, description: "another"}]});
        });

        it("keeps client-owned routing separate from the configured wire identity", async () => {
            const fixture = createCodexMockTestFixture();
            vi.spyOn(fixture.getCodexAppServerClient(), "configRead").mockResolvedValue(providerConfig("wire"));
            const agent = fixture.getCodexAcpAgent();
            await agent.setProvider({providerId: "openai", apiType: "openai", baseUrl: "https://example.invalid/client", headers: {Authorization: "dummy-secret"}});
            expect(await initializeAndAwaitFirstPush(fixture)).toEqual(centralStatus);
            await createPromptableSession(fixture);
            expect(authStatusUpdates(fixture)).toEqual([centralStatus]);
            expect(JSON.stringify(authStatusUpdates(fixture))).not.toContain("dummy-secret");
            expect(await agent.authStatus()).toEqual(centralStatus);
        });

        it("reports unknown when client routing hides the agent's default login", async () => {
            const fixture = createCodexMockTestFixture();
            const agent = fixture.getCodexAcpAgent();
            await agent.setProvider({providerId: "openai", apiType: "openai", baseUrl: "https://example.invalid/client"});
            vi.spyOn(fixture.getCodexAppServerClient(), "configRead").mockResolvedValue(providerConfig("custom-gateway"));
            const account = mockAccount(fixture, {type: "apiKey"});
            expect(await agent.authStatus()).toEqual({state: "unknown"});
            expect(account).not.toHaveBeenCalled();
            expect(authStatusUpdates(fixture)).toEqual([]);
        });

        it("does not mistake a gateway authentication friendly name for the provider ID", async () => {
            const fixture = createCodexMockTestFixture();
            await fixture.getCodexAcpAgent().authenticate(gatewayAuthRequest("wire"));
            expect(authStatusUpdates(fixture)).toEqual([{state: "authenticated", accounts: [{label: "Custom model gateway", active: true, description: "wire"}]}]);
        });
    });

    describe("capability", () => {
        it("is advertised in the initialize response as the standard auth.status", async () => {
            const fixture = createCodexMockTestFixture();

            const response = await fixture.getCodexAcpAgent().initialize({protocolVersion: PROTOCOL_VERSION});

            expect(response.agentCapabilities?.auth?.status).toEqual({});
            expect(response.agentCapabilities?._meta).toBeUndefined();
        });
    });

    describe("first push after initialize", () => {
        it("follows the initialize response and reports the account", async () => {
            const fixture = createCodexMockTestFixture();
            mockAccount(fixture, {
                type: "chatgpt",
                workspaceName: null,
                email: "user@example.com",
                planType: "plus",
            });

            await fixture.getCodexAcpAgent().initialize({protocolVersion: PROTOCOL_VERSION});

            // The response is ready to go out and nothing has been pushed yet, so the
            // client can never see the identity before it knows the agent pushes one.
            expect(authStatusUpdates(fixture)).toEqual([]);
            expect(await awaitAuthStatusUpdates(fixture, 1)).toEqual([CHAT_GPT_PLUS]);
        });

        it("reports an API key account", async () => {
            const fixture = createCodexMockTestFixture();
            mockAccount(fixture, {type: "apiKey"});

            expect(await initializeAndAwaitFirstPush(fixture))
                .toEqual({state: "authenticated", accounts: [{label: "OpenAI API key", active: true}]});
        });

        it("reports Bedrock as external auth", async () => {
            const fixture = createCodexMockTestFixture();
            mockAccount(fixture, {type: "amazonBedrock", usesCodexManagedCredentials: false});

            expect(await initializeAndAwaitFirstPush(fixture))
                .toEqual({state: "authenticated", accounts: [{label: "AWS Bedrock", active: true}]});
        });

        it.each([1, 2])("reports Google Cloud as external auth in ACP v%i", async (protocolVersion) => {
            const fixture = createCodexMockTestFixture();
            mockAccount(fixture, {type: "gcp"});

            await fixture.getCodexAcpAgent().initialize({protocolVersion});

            expect(await awaitAuthStatusUpdates(fixture, 1))
                .toEqual([{state: "authenticated", accounts: [{label: "Google Cloud", active: true}]}]);
        });

        it("reports a logged-out agent as kind none", async () => {
            const fixture = createCodexMockTestFixture();
            mockAccount(fixture, null);

            // The first push is unconditional: a known logged-out state is news too.
            expect(await initializeAndAwaitFirstPush(fixture))
                .toEqual(SIGNED_OUT);
        });

        it("reports gateway for a provider configured in Codex's own config", async () => {
            const fixture = createCodexMockTestFixture();
            mockAccount(fixture, {
                type: "chatgpt",
                workspaceName: null,
                email: "user@example.com",
                planType: "plus",
            });
            vi.spyOn(fixture.getCodexAcpClient(), "getAgentConfiguredModelProvider")
                .mockResolvedValue({identity: agentConfiguredProviderStatus("custom-provider"), state: "authenticated"});

            expect(await initializeAndAwaitFirstPush(fixture))
                .toEqual({state: "authenticated", accounts: [{label: "Custom model gateway", active: true, description: "custom-provider"}]});
        });

        it("ignores routing the client configured through the providers API", async () => {
            const fixture = createCodexMockTestFixture();
            const agent = fixture.getCodexAcpAgent();
            mockAccount(fixture, {
                type: "chatgpt",
                workspaceName: null,
                email: "user@example.com",
                planType: "plus",
            });

            await agent.setProvider({
                providerId: "openai",
                apiType: "openai",
                baseUrl: "https://gateway.example.com/v1",
            });

            expect(await initializeAndAwaitFirstPush(fixture)).toEqual(CHAT_GPT_PLUS);
        });

        it("capitalizes unknown plan values and omits the unknown plan marker", async () => {
            const rawPlanFixture = createCodexMockTestFixture();
            mockAccount(rawPlanFixture, {
                type: "chatgpt",
                workspaceName: null,
                email: null,
                planType: "prolite",
            });
            expect(await initializeAndAwaitFirstPush(rawPlanFixture))
                .toEqual({state: "authenticated", accounts: [{label: "ChatGPT Prolite", active: true}]});

            const unknownPlanFixture = createCodexMockTestFixture();
            mockAccount(unknownPlanFixture, {
                type: "chatgpt",
                workspaceName: null,
                email: null,
                planType: "unknown",
            });
            expect(await initializeAndAwaitFirstPush(unknownPlanFixture))
                .toEqual({state: "authenticated", accounts: [{label: "ChatGPT", active: true}]});
        });

        it("names the plan in the label and carries the email", async () => {
            const fixture = createCodexMockTestFixture();
            mockAccount(fixture, {
                type: "chatgpt",
                workspaceName: null,
                email: "user@example.com",
                planType: "business",
            });

            expect(await initializeAndAwaitFirstPush(fixture)).toEqual({
                state: "authenticated",
                accounts: [{label: "ChatGPT Business", active: true, email: "user@example.com"}],
            });
        });

        it("pushes nothing when the identity cannot be read", async () => {
            const fixture = createCodexMockTestFixture();
            vi.spyOn(fixture.getCodexAcpClient(), "getAccount")
                .mockRejectedValue(new Error("app-server is gone"));

            await fixture.getCodexAcpAgent().initialize({protocolVersion: PROTOCOL_VERSION});
            await drainScheduledWork();

            // An agent that cannot learn its identity says nothing, and the client
            // shows "not reported" instead of an invented state.
            expect(authStatusUpdates(fixture)).toEqual([]);
        });
    });

    describe("notification", () => {
        it("is sent after a successful authenticate", async () => {
            const fixture = createCodexMockTestFixture();
            vi.spyOn(fixture.getCodexAcpClient(), "authenticate").mockResolvedValue(true);
            mockAccount(fixture, {
                type: "chatgpt",
                workspaceName: null,
                email: "user@example.com",
                planType: "pro",
            });

            await fixture.getCodexAcpAgent().authenticate({methodId: "chat-gpt"});

            expect(authStatusUpdates(fixture)).toEqual([{state: "authenticated", accounts: [{label: "ChatGPT Pro", active: true, email: "user@example.com"}]}]);
        });

        it("reports the agent-owned login while client-driven routing is active", async () => {
            const fixture = createCodexMockTestFixture();
            const agent = fixture.getCodexAcpAgent();
            vi.spyOn(fixture.getCodexAcpClient(), "authenticate").mockResolvedValue(true);
            mockAccount(fixture, {
                type: "chatgpt",
                workspaceName: null,
                email: "user@example.com",
                planType: "plus",
            });

            await agent.setProvider({
                providerId: "openai",
                apiType: "openai",
                baseUrl: "https://gateway.example.com/v1",
            });
            await agent.authenticate({methodId: "chat-gpt"});

            expect(authStatusUpdates(fixture)).toEqual([CHAT_GPT_PLUS]);
        });

        it("is sent after a logout", async () => {
            const fixture = createCodexMockTestFixture();
            const agent = fixture.getCodexAcpAgent();
            vi.spyOn(fixture.getCodexAcpClient(), "authenticate").mockResolvedValue(true);
            vi.spyOn(fixture.getCodexAcpClient(), "logout").mockResolvedValue();
            const accountSpy = mockAccount(fixture, {
                type: "chatgpt",
                workspaceName: null,
                email: "user@example.com",
                planType: "pro",
            });

            await agent.authenticate({methodId: "chat-gpt"});
            accountSpy.mockResolvedValue({account: null, userId: null, requiresOpenaiAuth: true, workspaceRouting: null});
            await agent.logout({});

            expect(authStatusUpdates(fixture)).toEqual([
                {state: "authenticated", accounts: [{label: "ChatGPT Pro", active: true, email: "user@example.com"}]},
                SIGNED_OUT,
            ]);
        });

        it("is sent when the app-server pushes account/updated", async () => {
            const fixture = createCodexMockTestFixture();
            vi.spyOn(fixture.getCodexAcpClient(), "authenticate").mockResolvedValue(true);
            const account = {type: "chatgpt", email: "user@example.com", planType: "plus", workspaceName: null} as const;
            const read = mockAccount(fixture, account);
            const agent = fixture.getCodexAcpAgent();

            await agent.authenticate({methodId: "chat-gpt"});
            read.mockResolvedValue({account: {...account, planType: "pro"}, requiresOpenaiAuth: true, userId: null, workspaceRouting: null});
            agent.handleAccountUpdated({authMode: "chatgpt", planType: "pro", reason: null});

            expect(await awaitAuthStatusUpdates(fixture, 2)).toEqual([
                CHAT_GPT_PLUS,
                {state: "authenticated", accounts: [{label: "ChatGPT Pro", active: true, email: "user@example.com"}]},
            ]);
        });

        it("drops the last known email when the account kind changes", async () => {
            const fixture = createCodexMockTestFixture();
            vi.spyOn(fixture.getCodexAcpClient(), "authenticate").mockResolvedValue(true);
            mockAccount(fixture, {
                type: "chatgpt",
                workspaceName: null,
                email: "user@example.com",
                planType: "plus",
            });
            const agent = fixture.getCodexAcpAgent();

            await agent.authenticate({methodId: "chat-gpt"});
            agent.handleAccountUpdated({authMode: "apikey", planType: null, reason: null});

            expect((await awaitAuthStatusUpdates(fixture, 2)).at(-1)).toEqual({state: "authenticated", accounts: [{label: "OpenAI API key", active: true}]});
        });

        it("maps the bedrockAccessKeys auth mode to external Bedrock", async () => {
            const fixture = createCodexMockTestFixture();
            vi.spyOn(fixture.getCodexAcpClient(), "authenticate").mockResolvedValue(true);
            mockAccount(fixture, {
                type: "chatgpt",
                workspaceName: null,
                email: "user@example.com",
                planType: "plus",
            });
            const agent = fixture.getCodexAcpAgent();

            await agent.authenticate({methodId: "chat-gpt"});
            agent.handleAccountUpdated({authMode: "bedrockAccessKeys", planType: null, reason: null});

            expect((await awaitAuthStatusUpdates(fixture, 2)).at(-1)).toEqual({state: "authenticated", accounts: [{label: "AWS Bedrock", active: true}]});
        });

        it("is not sent again while the identity is unchanged", async () => {
            const fixture = createCodexMockTestFixture();
            vi.spyOn(fixture.getCodexAcpClient(), "authenticate").mockResolvedValue(true);
            mockAccount(fixture, {
                type: "chatgpt",
                workspaceName: null,
                email: "user@example.com",
                planType: "plus",
            });
            const agent = fixture.getCodexAcpAgent();

            // Four reads of the same login: two authenticates, the `initialize` read,
            // and an account push.
            await agent.authenticate({methodId: "chat-gpt"});
            await agent.authenticate({methodId: "chat-gpt"});
            await agent.initialize({protocolVersion: PROTOCOL_VERSION});
            agent.handleAccountUpdated({authMode: "chatgpt", planType: "plus", reason: null});
            await drainScheduledWork();

            expect(authStatusUpdates(fixture)).toEqual([CHAT_GPT_PLUS]);
        });

        it("is sent again once the identity actually changes", async () => {
            const fixture = createCodexMockTestFixture();
            vi.spyOn(fixture.getCodexAcpClient(), "authenticate").mockResolvedValue(true);
            const accountSpy = mockAccount(fixture, {
                type: "chatgpt",
                workspaceName: null,
                email: "user@example.com",
                planType: "plus",
            });
            const agent = fixture.getCodexAcpAgent();

            await agent.authenticate({methodId: "chat-gpt"});
            accountSpy.mockResolvedValue({
                userId: null,
                workspaceRouting: null,
                account: {
                    type: "chatgpt",
                    workspaceName: null,
                    email: "user@example.com",
                    planType: "pro",
                },
                requiresOpenaiAuth: false,
            });
            await agent.authenticate({methodId: "chat-gpt"});

            expect(authStatusUpdates(fixture)).toEqual([
                CHAT_GPT_PLUS,
                {state: "authenticated", accounts: [{label: "ChatGPT Pro", active: true, email: "user@example.com"}]},
            ]);
        });

        it("keeps the gateway status when an account event arrives", async () => {
            const fixture = createCodexMockTestFixture();
            mockAccount(fixture, {
                type: "chatgpt",
                workspaceName: null,
                email: "user@example.com",
                planType: "plus",
            });
            const agent = fixture.getCodexAcpAgent();

            await agent.authenticate(gatewayAuthRequest("ACME Gateway"));
            agent.handleAccountUpdated({authMode: "chatgpt", planType: "pro", reason: null});
            agent.handleAccountUpdated({authMode: null, planType: null, reason: null});
            await drainScheduledWork();

            // The account push says nothing about gateway authentication, so it is ignored.
            expect(authStatusUpdates(fixture))
                .toEqual([{state: "authenticated", accounts: [{label: "Custom model gateway", active: true, description: "ACME Gateway"}]}]);
        });
    });

    describe("freshness", () => {
        it("does not re-read the identity on a turn", async () => {
            const fixture = createCodexMockTestFixture();
            const accountSpy = mockAccount(fixture, {
                type: "chatgpt",
                workspaceName: null,
                email: "user@example.com",
                planType: "plus",
            });
            const sessionId = await createPromptableSession(fixture);
            accountSpy.mockClear();

            await fixture.getCodexAcpAgent().prompt({
                sessionId,
                prompt: [{type: "text", text: "hello"}],
            });
            await awaitAuthStatusUpdates(fixture, 1);

            // A login or a logout made elsewhere arrives as `account/updated`, so a
            // turn buys nothing by reading the account again.
            expect(accountSpy).not.toHaveBeenCalled();
        });

        it("reports an out-of-band login through the account/updated push", async () => {
            const fixture = createCodexMockTestFixture();
            const agent = fixture.getCodexAcpAgent();
            const read = mockAccount(fixture, null);
            await createPromptableSession(fixture);
            await awaitAuthStatusUpdates(fixture, 1);

            // Someone logs in from another terminal while this connection is idle.
            read.mockResolvedValue({
                account: {type: "chatgpt", planType: "pro", email: null, workspaceName: null}, requiresOpenaiAuth: true, userId: null, workspaceRouting: null,
            });
            agent.handleAccountUpdated({authMode: "chatgpt", planType: "pro", reason: null});

            expect(await awaitAuthStatusUpdates(fixture, 2)).toEqual([
                SIGNED_OUT,
                {state: "authenticated", accounts: [{label: "ChatGPT Pro", active: true}]},
            ]);
        });
    });

});

describe("accountFromUpdated", () => {
    const chatGpt: Account = {
        type: "chatgpt",
        workspaceName: null,
        email: "user@example.com",
        planType: "plus",
    };

    it("clears the account on a logout", () => {
        expect(accountFromUpdated({authMode: null, planType: null, reason: null}, chatGpt)).toBeNull();
    });

    it("keeps the email of a ChatGPT account and takes the new plan", () => {
        expect(accountFromUpdated({authMode: "chatgpt", planType: "pro", reason: null}, chatGpt))
            .toEqual({type: "chatgpt", email: "user@example.com", planType: "pro", workspaceName: null});
        expect(accountFromUpdated({authMode: "chatgpt", planType: null, reason: null}, {type: "apiKey"}))
            .toEqual({type: "chatgpt", email: null, planType: "unknown", workspaceName: null});
    });

    it("maps an API key and keeps the account for a mode with no account shape", () => {
        expect(accountFromUpdated({authMode: "apikey", planType: null, reason: null}, chatGpt)).toEqual({type: "apiKey"});
        expect(accountFromUpdated({authMode: "headers", planType: null, reason: null}, chatGpt)).toBe(chatGpt);
    });
});
