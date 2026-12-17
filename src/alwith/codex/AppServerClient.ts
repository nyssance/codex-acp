import type {CodexAppServerClient} from "../../CodexAppServerClient";
import type {ThreadItemsListResponse, ThreadTurnsListResponse} from "../../HistoryPages";
import type {GetAuthStatusParams} from "../../app-server/GetAuthStatusParams";
import type {GetAuthStatusResponse} from "../../app-server/GetAuthStatusResponse";
import type {
    GetAccountParams,
    GetAccountResponse,
    ThreadReadParams,
    ThreadReadResponse,
    ThreadTurnsListParams,
    ThreadItemsListParams,
} from "../../app-server/v2";

/** A view of the current upstream app-server, never a second process or connection. */
export class AppServerClient {
    private readonly signals = new WeakMap<CodexAppServerClient, AbortSignal>();
    private readonly current: () => CodexAppServerClient;

    constructor(current: () => CodexAppServerClient) {
        this.current = current;
    }

    get disconnectSignal(): AbortSignal {
        const client = this.current();
        let signal = this.signals.get(client);
        if (!signal) {
            const controller = new AbortController();
            signal = controller.signal;
            client.connectionLoss.onLost(() => controller.abort(new Error("Codex app-server disconnected")));
            this.signals.set(client, signal);
        }
        return signal;
    }

    request<T>(method: string, params: unknown): Promise<T> {
        return this.current().connection.sendRequest<T>(method, params);
    }
    threadRead(params: ThreadReadParams): Promise<ThreadReadResponse> {
        return this.current().threadRead(params);
    }
    threadTurnsList(params: ThreadTurnsListParams): Promise<ThreadTurnsListResponse> {
        return this.current().threadTurnsList(params);
    }
    threadItemsList(params: ThreadItemsListParams): Promise<ThreadItemsListResponse> {
        return this.current().threadItemsList(params);
    }
    accountRead(params: GetAccountParams): Promise<GetAccountResponse> {
        return this.current().accountRead(params);
    }
    getAuthStatus(params: GetAuthStatusParams): Promise<GetAuthStatusResponse> {
        return this.request("getAuthStatus", params);
    }
}
