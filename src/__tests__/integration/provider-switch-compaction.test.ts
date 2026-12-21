// Real Codex processes and isolated homes; only the model endpoints are mocked.
import * as acp from "@agentclientprotocol/sdk/unstable";
import {expect, it} from "bun:test";
import {legacySetSessionModel} from "../../AcpExtensions";
import {AgentMode} from "../../AgentMode";
import {createSpawnedAgentFixture} from "../CodexACPAgent/e2e/spawned-agent-fixture";
import {agentText, describeIntegration, INTEGRATION_MODEL_ID, sendPrompt} from "./integration-fixture";
import {compactionResponse, startMockResponsesServer, textResponse} from "./mock-responses-server";

const GATEWAY_MODEL = "gpt-5.6-terra";

function inputTexts(request: unknown): string[] {
    const input = (request as {input?: Array<{type?: string; content?: Array<{text?: string}>}>}).input ?? [];
    return input.flatMap(item => (item.type === "message" ? (item.content ?? []).map(part => part.text ?? "") : [`<${item.type}>`]));
}

describeIntegration("integration: compaction after a thread moves from OpenAI to a gateway", () => {
    it("compacts through the gateway model and keeps the summary in later requests", async () => {
        // Codex cannot change a thread's provider, so this thread stays on the built-in OpenAI provider
        // and Codex asks the gateway for a server-side compaction that only OpenAI implements.
        const openai = await startMockResponsesServer();
        const gateway = await startMockResponsesServer();
        const agent = await createSpawnedAgentFixture(async () => {}, {
            INITIAL_AGENT_MODE: AgentMode.ReadOnly.id,
            // Every OpenAI call of this Codex, including its model list, stays on the mock.
            CODEX_CONFIG: JSON.stringify({openai_base_url: openai.baseUrl}),
        });
        try {
            await agent.connection.request(acp.methods.agent.initialize, {
                protocolVersion: acp.PROTOCOL_VERSION,
                clientCapabilities: {fs: {readTextFile: true, writeTextFile: true}, terminal: true},
                clientInfo: {name: "vitest", version: "1.0.0"},
            });
            await agent.connection.request(acp.methods.agent.authenticate, {methodId: "api-key", _meta: {"api-key": {apiKey: "sk-test-not-real"}}});
            const {sessionId} = await agent.createSession();
            await legacySetSessionModel(agent.connection, {sessionId, modelId: INTEGRATION_MODEL_ID.toString()});
            openai.setResponseHandler(() => textResponse("native answer"));
            await sendPrompt(agent, sessionId, "first question");

            // Like a real gateway, this one serves its own model only and answers every request with text.
            gateway.setResponseHandler(request =>
                (request as {model?: unknown}).model === GATEWAY_MODEL
                    ? textResponse(inputTexts(request).at(-1)!.startsWith("You are performing a CONTEXT CHECKPOINT COMPACTION") ? "HANDOFF-SUMMARY" : "gateway answer")
                    : undefined,
            );
            await agent.connection.request("providers/set", {
                providerId: "openai",
                apiType: "openai",
                baseUrl: gateway.baseUrl,
                _meta: {codex: {id: "one", mode: "catalog", name: "One"}, alwith: {models: [{id: GATEWAY_MODEL, label: "Model A"}]}},
            });
            await agent.connection.request("session/set_config_option", {sessionId, configId: "model", value: `gateway:one:${GATEWAY_MODEL}`});

            expect((await sendPrompt(agent, sessionId, "second question")).stopReason).toBe("end_turn");
            expect((await sendPrompt(agent, sessionId, "/compact")).stopReason).toBe("end_turn");
            expect((await sendPrompt(agent, sessionId, "third question")).stopReason).toBe("end_turn");

            expect(agentText(agent, sessionId)).not.toContain("Error running remote compact task");
            const served = gateway.requests.filter(request => (request as {model?: unknown}).model === GATEWAY_MODEL);
            // The gateway never sees Codex's compaction protocol, only ordinary requests.
            expect(served.flatMap(inputTexts)).not.toContain("<compaction_trigger>");
            expect(served.flatMap(inputTexts)).not.toContain("<compaction>");
            const last = inputTexts(served.at(-1));
            expect(last.at(-1)).toBe("third question");
            expect(last.some(text => text.endsWith("HANDOFF-SUMMARY"))).toBe(true);
        } finally {
            try {
                await agent.dispose();
            } finally {
                await openai.close();
                await gateway.close();
            }
        }
    });
});

describeIntegration("integration: a model selected without a following turn", () => {
    it("is the model of the session when it is opened again", async () => {
        const openai = await startMockResponsesServer();
        const gateway = await startMockResponsesServer();
        const agent = await createSpawnedAgentFixture(async () => {}, {
            INITIAL_AGENT_MODE: AgentMode.ReadOnly.id,
            CODEX_CONFIG: JSON.stringify({openai_base_url: openai.baseUrl}),
        });
        try {
            await agent.connection.request(acp.methods.agent.initialize, {
                protocolVersion: acp.PROTOCOL_VERSION,
                clientCapabilities: {fs: {readTextFile: true, writeTextFile: true}, terminal: true},
                clientInfo: {name: "vitest", version: "1.0.0"},
            });
            await agent.connection.request(acp.methods.agent.authenticate, {methodId: "api-key", _meta: {"api-key": {apiKey: "sk-test-not-real"}}});
            await agent.connection.request("providers/set", {
                providerId: "openai",
                apiType: "openai",
                baseUrl: gateway.baseUrl,
                _meta: {codex: {id: "one", mode: "catalog", name: "One"}, alwith: {models: [{id: GATEWAY_MODEL, label: "Model A"}]}},
            });
            const {sessionId} = await agent.createSession();
            await legacySetSessionModel(agent.connection, {sessionId, modelId: INTEGRATION_MODEL_ID.toString()});
            openai.setResponseHandler(() => textResponse("native answer"));
            await sendPrompt(agent, sessionId, "first question");

            const selection = `gateway:one:${GATEWAY_MODEL}`;
            await agent.connection.request("session/set_config_option", {sessionId, configId: "model", value: selection});
            await agent.connection.request("session/close", {sessionId});
            const reopened = (await agent.connection.request("session/resume", {cwd: agent.workspaceDir, sessionId, mcpServers: []})) as {
                configOptions: Array<{id: string; currentValue: unknown}>;
            };
            expect(reopened.configOptions.find(option => option.id === "model")?.currentValue).toBe(selection);
            expect(gateway.requests).toHaveLength(0);
        } finally {
            try {
                await agent.dispose();
            } finally {
                await openai.close();
                await gateway.close();
            }
        }
    });
});

describeIntegration("integration: compaction after a thread moves from a gateway back to OpenAI", () => {
    it("compacts with the gateway model that wrote the history while an OpenAI model is selected", async () => {
        const openai = await startMockResponsesServer();
        const gateway = await startMockResponsesServer();
        const agent = await createSpawnedAgentFixture(async () => {}, {
            INITIAL_AGENT_MODE: AgentMode.ReadOnly.id,
            CODEX_CONFIG: JSON.stringify({openai_base_url: openai.baseUrl}),
        });
        try {
            await agent.connection.request(acp.methods.agent.initialize, {
                protocolVersion: acp.PROTOCOL_VERSION,
                clientCapabilities: {fs: {readTextFile: true, writeTextFile: true}, terminal: true},
                clientInfo: {name: "vitest", version: "1.0.0"},
            });
            await agent.connection.request(acp.methods.agent.authenticate, {methodId: "api-key", _meta: {"api-key": {apiKey: "sk-test-not-real"}}});
            const {sessionId} = await agent.createSession();
            await legacySetSessionModel(agent.connection, {sessionId, modelId: INTEGRATION_MODEL_ID.toString()});
            // OpenAI compacts on the server. Since Codex 0.178 a compaction answered with anything else fails the turn.
            const isCompaction = (request: unknown) =>
                ((request as {input?: Array<{type?: unknown}>}).input ?? []).at(-1)?.type === "compaction_trigger";
            openai.setResponseHandler(request => isCompaction(request) ? compactionResponse("OPENAI-COMPACTION") : textResponse("native answer"));
            gateway.setResponseHandler(request =>
                (request as {model?: unknown}).model === GATEWAY_MODEL
                    ? textResponse(inputTexts(request).at(-1)!.startsWith("You are performing a CONTEXT CHECKPOINT COMPACTION") ? "HANDOFF-SUMMARY" : "gateway answer")
                    : undefined,
            );
            await agent.connection.request("providers/set", {
                providerId: "openai",
                apiType: "openai",
                baseUrl: gateway.baseUrl,
                _meta: {codex: {id: "one", mode: "catalog", name: "One"}, alwith: {models: [{id: GATEWAY_MODEL, label: "Model A"}]}},
            });
            const select = (value: string) => agent.connection.request("session/set_config_option", {sessionId, configId: "model", value});

            await select(`gateway:one:${GATEWAY_MODEL}`);
            expect((await sendPrompt(agent, sessionId, "first question")).stopReason).toBe("end_turn");
            await select(INTEGRATION_MODEL_ID.model);
            expect((await sendPrompt(agent, sessionId, "/compact")).stopReason).toBe("end_turn");
            expect((await sendPrompt(agent, sessionId, "second question")).stopReason).toBe("end_turn");

            // Codex repeats the compaction with the model that wrote the history, on the route of the selected one.
            const models = (requests: unknown[]) => [...new Set(requests.map(request => String((request as {model?: unknown}).model)))];
            expect(models(openai.requests).filter(model => model === GATEWAY_MODEL || model.startsWith("gateway:"))).toEqual([]);
            expect(models(gateway.requests)).toEqual([GATEWAY_MODEL]);
            expect(inputTexts(gateway.requests.at(-1)).at(-1)).toMatch(/^You are performing a CONTEXT CHECKPOINT COMPACTION/);
            // The gateway's summary is the history of the next turn, which OpenAI serves.
            const next = inputTexts(openai.requests.find(request => inputTexts(request).at(-1) === "second question"));
            expect(next.some(text => text.endsWith("HANDOFF-SUMMARY"))).toBe(true);
        } finally {
            try {
                await agent.dispose();
            } finally {
                await openai.close();
                await gateway.close();
            }
        }
    });
});
