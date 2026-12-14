import type {JsonValue} from "../../app-server/serde_json/JsonValue";
import type {GetAccountResponse} from "../../app-server/v2";
import {ModelAliases, type ModelAlias} from "./modelAliases";
import {isRecord} from "../../permissions/json";
import {ResponsesProxy} from "./responsesProxy";

type Config = Record<string, JsonValue | undefined>;
type Destination = {baseUrl: string; service: "chatgpt" | "api"};
/** One gateway as a request reaches it: its endpoint, the headers that authenticate there, and what the proxy does for it. */
export type GatewayRoute = {apiType: "openai" | "anthropic"; baseUrl: string; headers: Record<string, string>; webSearch: boolean};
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

    /**
     * Gateways are reached by the model a request names, not by a thread's provider: a thread stays on
     * the provider it was created on, and every route hands a gateway model's request to that gateway.
     * The resolver is asked for each request, so a gateway changed or removed since takes effect at once.
     */
    gateways(resolve: (gateway: string) => GatewayRoute | null): void {
        const route = async (gateway: string): Promise<string> => {
            const selected = resolve(gateway);
            if (selected === null) throw new Error(`The provider connection "${gateway}" of this model is no longer configured`);
            const proxy = selected.apiType === "anthropic" ? this.messagesProxy : this.externalProxy;
            return proxy.route(selected.baseUrl, selected.headers, selected.webSearch);
        };
        for (const proxy of [this.proxy, this.externalProxy, this.messagesProxy]) proxy.routeGateways(route);
    }

    async config(config: Config, provider: string, context: Context, aliases?: ModelAlias[]): Promise<Config> {
        if (aliases !== undefined) {
            const effective = await context.readConfig();
            const base = effective.config["model_catalog_json"];
            config = {
                ...config,
                model_catalog_json: this.modelAliases.catalog(typeof base === "string" ? base : undefined, aliases),
            };
        }
        if (provider !== "openai") {
            // A provider of the user's own Codex configuration: its requests pass the same boundary.
            // The provider is defined by this thread's overrides or by the configuration Codex started with.
            const providers = isRecord(config["model_providers"]) ? config["model_providers"] : {};
            const inherited = isRecord(providers[provider]) ? undefined : (await context.readConfig()).config["model_providers"];
            const selected = isRecord(providers[provider]) ? providers[provider] : isRecord(inherited) ? inherited[provider] : undefined;
            if (!isRecord(selected) || typeof selected["base_url"] !== "string") return config;
            const destination = await this.destination(config, provider, context);
            const local = await this.externalProxy.route(destination.baseUrl);
            return {
                ...config,
                model_providers: {
                    ...providers,
                    // Codex reports the fields a provider leaves unset as null, and accepts none of them back.
                    [provider]: {...Object.fromEntries(Object.entries(selected).filter(([, value]) => value !== null)), base_url: local},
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
