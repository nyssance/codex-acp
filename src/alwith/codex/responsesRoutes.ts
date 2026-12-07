import type {JsonValue} from "../../app-server/serde_json/JsonValue";
import type {GetAccountResponse} from "../../app-server/v2";
import {ModelAliases, type ModelAlias} from "./modelAliases";
import {isRecord} from "../../permissions/json";
import {ResponsesProxy} from "./responsesProxy";

type Config = Record<string, JsonValue | undefined>;
type Destination = {baseUrl: string; service: "chatgpt" | "api"};
type Context = {
    cwd: string;
    readConfig(): Promise<{config: Record<string, unknown>}>;
    readAccount(): Promise<GetAccountResponse>;
};

/** Shared by successive app-server connections; owned by the ACP process. */
export class ResponsesRoutes {
    private readonly modelAliases = new ModelAliases();
    private readonly proxy = new ResponsesProxy();
    private readonly externalProxy = new ResponsesProxy("external");
    private readonly messagesProxy = new ResponsesProxy("external", "anthropic");
    private readonly contexts = new Map<string, {context: Context; resolve: () => Promise<string>}>();

    async config(
        config: Config,
        provider: string,
        context: Context,
        transportProvider: string = provider,
        aliases?: ModelAlias[],
        protocol: "openai" | "anthropic" = "openai",
        webSearch = false,
    ): Promise<Config> {
        const externalProxy = protocol === "anthropic" ? this.messagesProxy : this.externalProxy;
        if (aliases !== undefined) {
            const effective = await context.readConfig();
            const base = effective.config["model_catalog_json"];
            config = {
                ...config,
                model_catalog_json: this.modelAliases.catalog(typeof base === "string" ? base : undefined, aliases),
            };
        }
        if (provider !== "openai") {
            const providers = config["model_providers"];
            if (!providers || typeof providers !== "object" || Array.isArray(providers)) return config;
            const selected = providers[provider];
            if (!selected || typeof selected !== "object" || Array.isArray(selected) || typeof selected["base_url"] !== "string")
                return config;
            const destination = await this.destination(config, provider, context);
            if (transportProvider === "openai") {
                const headers: Record<string, string> = {};
                const configuredHeaders = selected["http_headers"];
                if (configuredHeaders && typeof configuredHeaders === "object" && !Array.isArray(configuredHeaders))
                    for (const [name, value] of Object.entries(configuredHeaders))
                        if (typeof value === "string") headers[name.toLowerCase()] = value;
                const environmentHeaders = selected["env_http_headers"];
                if (environmentHeaders && typeof environmentHeaders === "object" && !Array.isArray(environmentHeaders))
                    for (const [name, variable] of Object.entries(environmentHeaders)) {
                        const value = typeof variable === "string" ? process.env[variable] : undefined;
                        if (value !== undefined && value.trim().length > 0) headers[name.toLowerCase()] = value;
                    }
                const keyVariable = selected["env_key"];
                let token = selected["experimental_bearer_token"];
                if (typeof keyVariable === "string") {
                    token = process.env[keyVariable];
                    if (typeof token !== "string" || token.trim().length === 0)
                        throw new Error(`Missing environment variable: ${keyVariable}`);
                }
                if (typeof token === "string") headers["authorization"] = `Bearer ${token}`;
                const local = await externalProxy.route(destination.baseUrl, headers, webSearch);
                const remaining = {...providers};
                delete remaining[provider];
                return {
                    ...config,
                    model_providers: remaining,
                    openai_base_url: local,
                };
            }
            const local = await externalProxy.route(destination.baseUrl, undefined, webSearch);
            const remapped = {...providers};
            if (transportProvider !== provider) delete remapped[provider];
            return {
                ...config,
                model_providers: {
                    ...remapped,
                    [transportProvider]: {
                        ...selected,
                        base_url: local,
                        ...(transportProvider !== provider ? {requires_openai_auth: false} : {}),
                    },
                },
            };
        }
        const configuredBase = config["openai_base_url"];
        const key = JSON.stringify([context.cwd, configuredBase ?? null]);
        let route = this.contexts.get(key);
        if (route) {
            // A recovered app-server replaces the reader; existing route URLs stay valid.
            route.context = context;
        } else {
            const created = {
                context,
                resolve: async () => (await this.destination({openai_base_url: configuredBase}, "openai", created.context)).baseUrl,
            };
            this.contexts.set(key, created);
            route = created;
        }
        // The stable resolver also deduplicates concurrent opens in ResponsesProxy.
        // Opening history never blocks on account or workspace-routing discovery.
        const local = await this.proxy.route(route.resolve);
        if (transportProvider !== "openai")
            return {
                ...config,
                model_providers: {
                    [transportProvider]: {
                        name: "Native Responses",
                        base_url: local,
                        wire_api: "responses",
                        requires_openai_auth: true,
                    },
                },
            };
        return {...config, openai_base_url: local};
    }

    /** Both forwarding and realtime defaults resolve the same upstream identity. */
    private async destination(overrides: Config, provider: string, context: Context, effective?: Record<string, unknown>, realtime = false): Promise<Destination> {
        const read = async (): Promise<Record<string, unknown>> => effective ??= (await context.readConfig()).config;
        let base: unknown;
        if (realtime) base = overrides["experimental_realtime_webrtc_call_base_url"] ?? (await read())["experimental_realtime_webrtc_call_base_url"];
        if (typeof base !== "string" || base.length === 0) {
            if (provider === "openai") {
                base = overrides["openai_base_url"] ?? (await read())["openai_base_url"] ?? process.env["OPENAI_BASE_URL"];
                if (typeof base !== "string" || base.length === 0) {
                    const account = await context.readAccount();
                    base = account.account?.type === "chatgpt" ? "https://chatgpt.com/backend-api/codex" : "https://api.openai.com/v1";
                }
            } else {
                const providers = overrides["model_providers"];
                const configured = isRecord(providers) ? providers[provider] : undefined;
                const inherited = isRecord(configured) ? undefined : (await read())["model_providers"];
                const selected = configured ?? (isRecord(inherited) ? inherited[provider] : undefined);
                if (!isRecord(selected) || typeof selected["base_url"] !== "string") throw new Error(`Missing provider route: ${provider}`);
                base = selected["base_url"];
            }
        }
        if (typeof base !== "string") throw new Error("Missing upstream base URL");
        const url = new URL(base);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
            throw new Error("Invalid upstream base URL");
        return {baseUrl: url.href.replace(/\/$/, ""), service: url.pathname.includes("/backend-api") ? "chatgpt" : "api"};
    }

    /** Choose before Codex serializes an unset voice as an API default behind our opaque URL. */
    async realtimeStart(params: Record<string, unknown>, overrides: Config, provider: string, context: Context): Promise<Record<string, unknown>> {
        if (params["version"] !== "v3" || !isRecord(params["transport"]) || params["transport"]["type"] !== "webrtc" || params["voice"] != null)
            return params;
        const effective = (await context.readConfig()).config;
        const realtime = isRecord(overrides["realtime"]) ? overrides["realtime"] : {};
        const configured = isRecord(effective["realtime"]) ? effective["realtime"] : {};
        const voice = overrides["realtime.voice"] ?? realtime["voice"] ?? configured["voice"];
        if (typeof voice === "string") return {...params, voice};
        const destination = await this.destination(overrides, provider, context, effective, true);
        return {...params, voice: destination.service === "chatgpt" ? "cove" : "marin"};
    }

    close(): void {
        this.proxy.close();
        this.externalProxy.close();
        this.messagesProxy.close();
        this.contexts.clear();
        this.modelAliases.close();
    }
}
