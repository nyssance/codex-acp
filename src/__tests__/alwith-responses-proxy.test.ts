import {afterEach, describe, expect, it, vi} from "bun:test";
import {once} from "node:events";
import {createServer, request as httpRequest, type Server} from "node:http";
import {gzipSync, zstdCompressSync} from "node:zlib";

import WebSocket, {type RawData, WebSocketServer} from "ws";

import {PROXY_DIAGNOSTIC_PREFIX, ProxyDiagnostics} from "../alwith/codex/proxyDiagnostics";

import {paymentRequiredNotice, ResponsesProxy, takeMoveToHttp} from "../alwith/codex/responsesProxy";

const foreign = {
    type: "reasoning",
    content: [{type: "reasoning_text", text: "foreign"}],
    summary: [],
    encrypted_content: "opaque",
};
const message = {
    type: "message",
    role: "user",
    content: [{type: "input_text", text: "hello"}],
};
const body = JSON.stringify({input: [foreign, message]});
const cleanup: Array<() => void> = [];
afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const close of cleanup.splice(0).toReversed()) close();
});
async function listen(server: Server): Promise<string> {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanup.push(() => {
        server.closeAllConnections();
        server.close();
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No TCP address");
    return `http://127.0.0.1:${address.port}`;
}
function proxy(): ResponsesProxy {
    const value = new ResponsesProxy();
    cleanup.push(() => value.close());
    return value;
}
async function receive(socket: WebSocket): Promise<string> {
    const [data] = (await once(socket, "message")) as [RawData];
    return rawText(data);
}

/** A ws frame as text: Buffer, Buffer list or ArrayBuffer. */
function rawText(data: RawData): string {
    return (Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)).toString("utf8");
}

describe("Responses compatibility transport", () => {
    it("preserves the upstream Responses image-size error status and body", async () => {
        const error = '{"request_id":"image-limit","code":"BadRequest.TooLarge","message":"Exceeded limit on max bytes per data-uri item : 20971520"}';
        const upstream = createServer((_request, response) =>
            response.writeHead(400, {"content-type": "application/json"}).end(error),
        );
        const external = new ResponsesProxy("external");
        cleanup.push(() => external.close());
        const route = await external.route(await listen(upstream));
        const response = await fetch(`${route}/responses`, {method: "POST", body});
        expect(response.status).toBe(400);
        expect(response.headers.get("content-type")).toBe("application/json");
        expect(await response.text()).toBe(error);
    });

    it.each(["/images/generations", "/alpha/search"])("forwards %s JSON unchanged with auth, query and upstream errors", async path => {
        let received: unknown;
        const upstream = createServer((request, response) => void (async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk));
            received = {
                path: request.url,
                method: request.method,
                auth: request.headers.authorization,
                account: request.headers["chatgpt-account-id"],
                body: Buffer.concat(chunks).toString(),
            };
            response.writeHead(429, {"retry-after": "7"}).end("tool limit");
        })());
        const route = await proxy().route(`${await listen(upstream)}/backend-api/codex`);
        const payload = JSON.stringify({
            model: "gpt-image-2",
            prompt: "A lakeside walk",
            input: [foreign, message],
        });
        const response = await fetch(`${route}${path}?test=1`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: "Bearer tool-test",
                "chatgpt-account-id": "account",
            },
            body: payload,
        });
        expect(response.status).toBe(429);
        expect(response.headers.get("retry-after")).toBe("7");
        expect(await response.text()).toBe("tool limit");
        expect(received).toEqual({
            path: `/backend-api/codex${path}?test=1`,
            method: "POST",
            auth: "Bearer tool-test",
            account: "account",
            body: payload,
        });
    });

    it("preserves image edit multipart bytes and encoding", async () => {
        let received: Buffer | undefined;
        let contentType: string | undefined;
        let encoding: string | undefined;
        const upstream = createServer((request, response) => void (async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk));
            received = Buffer.concat(chunks);
            contentType = request.headers["content-type"];
            encoding = request.headers["content-encoding"];
            response.writeHead(200, {"content-type": "application/json"}).end('{"data":[{"b64_json":"image"}]}');
        })());
        const route = await proxy().route(`${await listen(upstream)}/v1`);
        const multipart = Buffer.concat([
            Buffer.from('--image\r\nContent-Disposition: form-data; name="image"; filename="test.png"\r\nContent-Type: image/png\r\n\r\n'),
            Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]),
            Buffer.from("\r\n--image--\r\n"),
        ]);
        const bytes = zstdCompressSync(multipart);
        const response = await fetch(`${route}/images/edits`, {
            method: "POST",
            headers: {
                "content-type": "multipart/form-data; boundary=image",
                "content-encoding": "zstd",
            },
            body: new Uint8Array(bytes),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            data: [{b64_json: "image"}],
        });
        expect(received).toEqual(bytes);
        expect(contentType).toBe("multipart/form-data; boundary=image");
        expect(encoding).toBe("zstd");
    });

    it("forwards voice listing as GET without a request body", async () => {
        let received: unknown;
        const upstream = createServer((request, response) => void (async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk));
            received = {
                method: request.method,
                path: request.url,
                bytes: Buffer.concat(chunks).length,
            };
            response.writeHead(200).end("voices");
        })());
        const route = await proxy().route(await listen(upstream));
        const response = await fetch(`${route}/realtime/voices`);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("voices");
        expect(received).toEqual({
            method: "GET",
            path: "/realtime/voices",
            bytes: 0,
        });
    });

    it("rejects unsupported tool paths and methods without contacting upstream", async () => {
        let calls = 0;
        const upstream = createServer((_request, response) => {
            calls++;
            response.writeHead(200).end("unexpected");
        });
        const route = await proxy().route(await listen(upstream));
        for (const [path, method] of [
            ["/images/unknown", "POST"],
            ["/images/generations", "GET"],
            ["/alpha/search", "DELETE"],
        ] as const) {
            const response = await fetch(`${route}${path}`, {method});
            expect(response.status).toBe(404);
        }
        expect(calls).toBe(0);
    });

    it("decodes zstd, preserves auth and streams SSE through the original base path", async () => {
        const server = createServer(
            (req, res) =>
                void (async () => {
                    const chunks: Buffer[] = [];
                    for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
                    res.writeHead(200, {"content-type": "text/event-stream"});
                    res.write(
                        `data: ${JSON.stringify({path: req.url, auth: req.headers.authorization, account: req.headers["chatgpt-account-id"], encoding: req.headers["content-encoding"] ?? null, body: JSON.parse(Buffer.concat(chunks).toString()) as unknown})}\n\n`,
                    );
                    res.end("data: [DONE]\n\n");
                })(),
        );
        const base = await listen(server);
        const route = await proxy().route(`${base}/backend-api/codex`);
        const response = await fetch(`${route}/responses`, {
            method: "POST",
            headers: {
                authorization: "Bearer test",
                "chatgpt-account-id": "account",
                "content-encoding": "zstd",
            },
            body: new Uint8Array(zstdCompressSync(body)),
        });
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(JSON.parse(text.split("\n")[0]!.slice(6))).toEqual({
            path: "/backend-api/codex/responses",
            auth: "Bearer test",
            account: "account",
            encoding: null,
            body: {input: [message]},
        });
        expect(text).toContain("data: [DONE]");
    });

    it("does not follow an upstream HTTP redirect", async () => {
        let calls = 0;
        const base = await listen(
            createServer((_req, res) => {
                calls++;
                res.writeHead(307, {location: "/must-not-follow"}).end("redirect");
            }),
        );
        const route = await proxy().route(base);
        const response = await fetch(`${route}/responses`, {
            method: "POST",
            body,
            redirect: "manual",
        });
        expect(response.status).toBe(307);
        expect(await response.text()).toBe("redirect");
        expect(calls).toBe(1);
    });

    it.runIf("Bun" in globalThis)("reports safe Bun transport codes without upstream credentials", async () => {
        const downstreamFetch = globalThis.fetch;
        vi.stubGlobal("fetch", async () => {
            throw Object.assign(new Error("https://secret:token@example.test"), {code: "ECONNREFUSED"});
        });
        const route = await proxy().route("https://example.test/v1");
        const response = await downstreamFetch(`${route}/responses`, {
            method: "POST",
            body,
        });
        expect(response.status).toBe(502);
        const text = await response.text();
        expect(text).toContain("ECONNREFUSED");
        expect(text).not.toMatch(/secret|token|example\.test/);
    });

    it("filters every websocket request, preserves incremental IDs and closes the upstream on cancellation", async () => {
        const server = createServer();
        const wss = new WebSocketServer({server});
        cleanup.push(() => wss.close());
        let upstreamClosed: Promise<unknown> | undefined;
        wss.on("connection", (socket, req) => {
            upstreamClosed = once(socket, "close");
            socket.on("message", data =>
                socket.send(
                    JSON.stringify({
                        body: JSON.parse(rawText(data)) as unknown,
                        auth: req.headers.authorization,
                        path: req.url,
                    }),
                ),
            );
        });
        const route = await proxy().route(await listen(server));
        const client = new WebSocket(`${route.replace("http:", "ws:")}/responses`, {
            headers: {authorization: "Bearer ws-test"},
        });
        cleanup.push(() => client.terminate());
        await once(client, "open");
        let received = receive(client);
        client.send(body);
        expect(JSON.parse(await received)).toEqual({
            body: {input: [message]},
            auth: "Bearer ws-test",
            path: "/responses",
        });
        received = receive(client);
        client.send(
            JSON.stringify({
                type: "response.create",
                previous_response_id: "previous",
                input: [foreign, message],
            }),
        );
        expect((JSON.parse(await received) as {body: unknown}).body).toEqual({
            type: "response.create",
            previous_response_id: "previous",
            input: [message],
        });
        client.close(1000);
        await upstreamClosed;
    });

    it("forwards HTTP errors without retrying, and rejects unknown routes without upstream traffic", async () => {
        let calls = 0;
        const server = createServer((_req, res) => {
            calls++;
            res.writeHead(429, {"retry-after": "7"}).end("rate limited");
        });
        const route = await proxy().route(await listen(server));
        const response = await fetch(`${route}/responses`, {
            method: "POST",
            body,
        });
        expect(response.status).toBe(429);
        expect(response.headers.get("retry-after")).toBe("7");
        expect(await response.text()).toBe("rate limited");
        const forbidden = await fetch(`${new URL(route).origin}/unknown/responses`, {method: "POST", body});
        expect(forbidden.status).toBe(404);
        expect(calls).toBe(1);
    });

    it.each([401, 429, 426])("preserves upstream websocket handshake status %s and retry headers", async status => {
        const server = createServer();
        server.on("upgrade", (_request, socket) =>
            socket.end(`HTTP/1.1 ${status} Rejected\r\nRetry-After: 7\r\nContent-Length: 8\r\nConnection: close\r\n\r\nrejected`),
        );
        const route = await proxy().route(await listen(server));
        const client = new WebSocket(`${route.replace("http:", "ws:")}/responses`);
        cleanup.push(() => client.terminate());
        const result = await new Promise<{
            status: number | undefined;
            retry: string | undefined;
            body: string;
        }>((resolve, reject) => {
            client.on("error", reject);
            client.on("open", () => reject(new Error("Proxy accepted a rejected upstream handshake")));
            client.on("unexpected-response", (_request, response) => {
                const chunks: Buffer[] = [];
                response.on("data", (data: Buffer) => chunks.push(data));
                response.on("end", () =>
                    resolve({
                        status: response.statusCode,
                        retry: response.headers["retry-after"],
                        body: Buffer.concat(chunks).toString(),
                    }),
                );
            });
        });
        expect(result).toEqual({status, retry: "7", body: "rejected"});
    });

    it("aborts upstream HTTP streaming when the downstream is cancelled", async () => {
        let disconnected: Promise<unknown> | undefined;
        const server = createServer((_req, res) => {
            disconnected = once(res, "close");
            res.writeHead(200, {"content-type": "text/event-stream"});
            res.write("data: first\n\n");
        });
        const route = await proxy().route(await listen(server));
        const abort = new AbortController();
        const response = await fetch(`${route}/responses`, {
            method: "POST",
            body,
            signal: abort.signal,
        });
        expect((await response.body!.getReader().read()).done).toBe(false);
        abort.abort();
        await disconnected;
    });

    it("closes listeners and active websocket connections when disposed", async () => {
        const server = createServer();
        const wss = new WebSocketServer({server});
        cleanup.push(() => wss.close());
        const value = proxy();
        const route = await value.route(await listen(server));
        const client = new WebSocket(`${route.replace("http:", "ws:")}/responses`);
        cleanup.push(() => client.terminate());
        await once(client, "open");
        const closed = once(client, "close");
        value.close();
        await closed;
        await expect(fetch(`${route}/responses`, {method: "POST", body})).rejects.toThrow();
        await expect(value.route("https://api.openai.com/v1")).rejects.toThrow(/closed/);
    });
});

it("preserves the native ChatGPT realtime call contract behind a local route", async () => {
    let received: unknown;
    const upstream = createServer((request, response) => void (async () => {
        const chunks: Buffer[] = [];
        for await (const bytes of request) chunks.push(Buffer.from(bytes));
        expect(request.url).toBe("/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas");
        expect(request.headers["content-type"]).toBe("application/json");
        received = JSON.parse(Buffer.concat(chunks).toString());
        response
            .writeHead(201, {
                "content-type": "application/sdp",
                location: "/realtime/calls/rtc_test",
            })
            .end("answer");
    })());
    const route = await proxy().route(`${await listen(upstream)}/backend-api/codex`);
    const form = new FormData();
    form.set("sdp", "v=0\r\no=offer\r\n");
    form.set("session", JSON.stringify({type: "realtime", model: "test"}));
    const result = await fetch(`${route}/live`, {method: "POST", body: form});
    expect(result.status).toBe(201);
    expect(await result.text()).toBe("answer");
    expect(result.headers.get("location")).toBe("/realtime/calls/rtc_test");
    expect(received).toEqual({
        sdp: "v=0\r\no=offer\r\n",
        session: {type: "realtime", model: "test"},
    });
});

it("preserves API realtime multipart bytes without applying Responses transformations", async () => {
    let received = "";
    const upstream = createServer((request, response) => void (async () => {
        for await (const bytes of request) received += bytes.toString();
        expect(request.url).toBe("/v1/live");
        expect(request.headers["content-type"]).toBe("multipart/form-data; boundary=test");
        response.writeHead(201).end("answer");
    })());
    const route = await proxy().route(`${await listen(upstream)}/v1`);
    const body = '--test\r\nContent-Disposition: form-data; name="sdp"\r\n\r\noffer\r\n--test--\r\n';
    const result = await fetch(`${route}/live`, {
        method: "POST",
        headers: {"content-type": "multipart/form-data; boundary=test"},
        body,
    });
    expect(result.status).toBe(201);
    expect(await result.text()).toBe("answer");
    expect(received).toBe(body);
});

it("forwards realtime websocket messages unchanged", async () => {
    const server = createServer();
    const ws = new WebSocketServer({server});
    cleanup.push(() => ws.close());
    ws.on("connection", socket => socket.on("message", message => socket.send(message, {binary: false})));
    const route = await proxy().route(await listen(server));
    const socket = new WebSocket(`${route.replace("http:", "ws:")}/realtime?call_id=rtc_test`);
    cleanup.push(() => socket.terminate());
    await once(socket, "open");
    const reply = receive(socket);
    socket.send(body);
    expect(await reply).toBe(body);
});

it("preserves ChatGPT live websocket routing after backend path translation", async () => {
    const server = createServer();
    const ws = new WebSocketServer({server});
    cleanup.push(() => ws.close());
    let path: string | undefined;
    ws.on("connection", (socket, request) => {
        path = request.url;
        socket.on("message", message => socket.send(message, {binary: false}));
    });
    const route = await proxy().route(`${await listen(server)}/backend-api/codex`);
    const socket = new WebSocket(`${route.replace("http:", "ws:")}/live`);
    cleanup.push(() => socket.terminate());
    await once(socket, "open");
    const reply = receive(socket);
    socket.send(body);
    expect(await reply).toBe(body);
    expect(path).toBe("/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas");
});

it("exports correlated reset diagnostics without credentials, routing tokens or request content", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const upstream = createServer(request => request.socket.destroy());
    const base = await listen(upstream);
    const route = await proxy().route(`${base}/private-provider-path`);
    const response = await fetch(`${route}/responses`, {
        method: "POST",
        headers: {authorization: "Bearer private-api-key"},
        body: JSON.stringify({
            input: [
                {
                    type: "message",
                    role: "user",
                    content: [{type: "input_text", text: "private-prompt"}],
                },
            ],
        }),
    });
    expect(response.status).toBe(502);
    await response.text();
    const lines = log.mock.calls.map(call => String(call[0])).filter(line => line.startsWith(PROXY_DIAGNOSTIC_PREFIX));
    const allEvents = lines.map(line => JSON.parse(line.slice(PROXY_DIAGNOSTIC_PREFIX.length)));
    const requestId = allEvents.findLast(event => event.phase === "started").requestId;
    const events = allEvents.filter(event => event.requestId === requestId);
    expect(events.map(event => event.phase)).toEqual(["started", "failed"]);
    expect(new Set(events.map(event => event.requestId)).size).toBe(1);
    expect(events[1]).toMatchObject({
        stage: "connect_upstream",
        targetHost: "127.0.0.1",
        endpoint: "responses",
        status: null,
    });
    expect(events[1].errors).toContain("ECONNRESET");
    for (const secret of ["private-api-key", "private-prompt", "private-provider-path", new URL(route).pathname.slice(1)]) {
        expect(lines.join("\n")).not.toContain(secret);
    }
});

it("records upstream status, request ID and streamed bytes with a single terminal diagnostic", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const upstream = createServer((_request, response) => {
        response.writeHead(200, {
            "content-type": "text/event-stream",
            "x-request-id": "req_test123",
        });
        response.write("data: first\n\n");
        response.end("data: [DONE]\n\n");
    });
    const route = await proxy().route(await listen(upstream));
    const response = await fetch(`${route}/responses`, {
        method: "POST",
        body,
    });
    const text = await response.text();
    const events = log.mock.calls
        .map(call => String(call[0]))
        .filter(line => line.startsWith(PROXY_DIAGNOSTIC_PREFIX))
        .map(line => JSON.parse(line.slice(PROXY_DIAGNOSTIC_PREFIX.length)));
    expect(events.map(event => event.phase)).toEqual(["started", "headers", "completed"]);
    expect(events.at(-1)).toMatchObject({
        status: 200,
        upstreamRequestId: "req_test123",
        receivedBytes: Buffer.byteLength(text),
        errors: [],
    });
    expect(events.at(-1).firstByteMs).toBeTypeOf("number");
});

it("reports a truncated upstream stream as failure without injecting error text into SSE", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const upstream = createServer((_request, response) => {
        response.writeHead(200, {"content-type": "text/event-stream"});
        response.write("data: partial\n\n");
        setTimeout(() => response.destroy(), 10);
    });
    const route = await proxy().route(await listen(upstream));
    const response = await fetch(`${route}/responses`, {
        method: "POST",
        body,
    });
    await expect(response.text()).rejects.toThrow();
    await new Promise(resolve => setImmediate(resolve));
    const allEvents = log.mock.calls
        .map(call => String(call[0]))
        .filter(line => line.startsWith(PROXY_DIAGNOSTIC_PREFIX))
        .map(line => JSON.parse(line.slice(PROXY_DIAGNOSTIC_PREFIX.length)));
    const requestId = allEvents.findLast(event => event.phase === "started").requestId;
    const events = allEvents.filter(event => event.requestId === requestId);
    expect(events.map(event => event.phase)).toEqual(["started", "headers", "failed"]);
    expect(events.at(-1)).toMatchObject({
        stage: "read_response",
        status: 200,
    });
});

it("isolates gateway credentials from native HTTP authentication", async () => {
    let headers: Record<string, unknown> = {};
    const upstream = createServer((request, response) => {
        headers = request.headers;
        response.end("ok");
    });
    const value = proxy();
    const base = await listen(upstream);
    const route = await value.route(base, {
        authorization: "Bearer gateway-key",
    });
    const other = await value.route(base, {
        authorization: "Bearer another-key",
    });
    expect(other).not.toBe(route);
    const result = await fetch(`${route}/responses`, {
        method: "POST",
        body: "{}",
        headers: {
            "content-type": "application/json",
            authorization: "Bearer native-private-key",
            "chatgpt-account-id": "native-account",
            "x-native-secret": "private",
        },
    });
    expect(await result.text()).toBe("ok");
    expect(headers["authorization"]).toBe("Bearer gateway-key");
    expect(headers["chatgpt-account-id"]).toBeUndefined();
    expect(headers["x-native-secret"]).toBeUndefined();
});

it("isolates gateway credentials on websocket upgrades", async () => {
    const server = createServer();
    const websocket = new WebSocketServer({server});
    cleanup.push(() => websocket.close());
    let headers: Record<string, unknown> = {};
    websocket.on("connection", (socket, request) => {
        headers = request.headers;
        socket.send("ready");
    });
    const route = await proxy().route(await listen(server), {
        authorization: "Bearer gateway-key",
    });
    const socket = new WebSocket(`${route.replace("http:", "ws:")}/responses`, {
        headers: {
            authorization: "Bearer native-key",
            "chatgpt-account-id": "private-account",
        },
    });
    cleanup.push(() => socket.terminate());
    expect(await receive(socket)).toBe("ready");
    expect(headers["authorization"]).toBe("Bearer gateway-key");
    expect(headers["chatgpt-account-id"]).toBeUndefined();
});

describe("a request whose model names a gateway", () => {
    const create = (model: string): string => JSON.stringify({model, input: [message], stream: true});
    /** An upstream that records what reached it and answers with one SSE event. */
    async function upstream(name: string): Promise<{url: string; requests: Array<{path: string; headers: Record<string, unknown>; body: Record<string, unknown>}>}> {
        const requests: Array<{path: string; headers: Record<string, unknown>; body: Record<string, unknown>}> = [];
        const server = createServer((request, response) => void (async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk));
            requests.push({path: request.url!, headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8"))});
            response.writeHead(200, {"content-type": "text/event-stream"}).end(`data: {"type":"response.completed","from":"${name}"}\n\n`);
        })());
        return {url: await listen(server), requests};
    }

    it("reaches that gateway with only its credential, from the account's own route and from another gateway's", async () => {
        const account = await upstream("account");
        const first = await upstream("first");
        const second = await upstream("second");
        const native = proxy();
        const external = new ResponsesProxy("external");
        cleanup.push(() => external.close());
        const keys: Record<string, string> = {first: "first-key", second: "second-key"};
        const gateways = async (id: string): Promise<string> => {
            const base = id === "first" ? first.url : id === "second" ? second.url : null;
            if (base === null) throw new Error(`The provider connection "${id}" of this model is no longer configured`);
            return external.route(`${base}/v1`, {authorization: `Bearer ${keys[id]!}`});
        };
        native.routeGateways(gateways);
        external.routeGateways(gateways);
        const accountRoute = await native.route(`${account.url}/backend-api/codex`);
        const headers = {authorization: "Bearer account-token", "chatgpt-account-id": "account", "content-type": "application/json"};

        // The compaction of a history written on a gateway, sent after the person moved to one of Codex's models.
        const moved = await fetch(`${accountRoute}/responses`, {method: "POST", headers, body: create("gateway:first:same-name")});
        expect(await moved.text()).toContain('"from":"first"');
        expect(first.requests[0]).toMatchObject({path: "/v1/responses", body: {model: "same-name"}});
        expect(first.requests[0]!.headers["authorization"]).toBe("Bearer first-key");
        expect(first.requests[0]!.headers["chatgpt-account-id"]).toBeUndefined();
        expect(first.requests[0]!.headers["x-alwith-gateway-handover"]).toBeUndefined();

        // Two gateways that serve a model of the same name stay apart.
        const other = await fetch(`${accountRoute}/responses`, {method: "POST", headers, body: create("gateway:second:same-name")});
        expect(await other.text()).toContain('"from":"second"');
        expect(second.requests[0]!.headers["authorization"]).toBe("Bearer second-key");

        // A request sent on one gateway's route for another gateway's model.
        const firstRoute = await gateways("first");
        const crossed = await fetch(`${firstRoute}/responses`, {method: "POST", headers, body: create("gateway:second:same-name")});
        expect(await crossed.text()).toContain('"from":"second"');
        expect(first.requests).toHaveLength(1);

        // The credential is read for each request.
        keys["first"] = "rotated-key";
        await (await fetch(`${accountRoute}/responses`, {method: "POST", headers, body: create("gateway:first:same-name")})).text();
        expect(first.requests[1]!.headers["authorization"]).toBe("Bearer rotated-key");

        // One of Codex's own models stays on the account's route, with the account.
        const own = await fetch(`${accountRoute}/responses`, {method: "POST", headers, body: create("native:gpt-own")});
        expect(await own.text()).toContain('"from":"account"');
        expect(account.requests).toHaveLength(1);
        expect(account.requests[0]).toMatchObject({path: "/backend-api/codex/responses", body: {model: "gpt-own"}});
        expect(account.requests[0]!.headers["authorization"]).toBe("Bearer account-token");
    });

    it("fails by name when its gateway is no longer configured, without reaching any upstream", async () => {
        const account = await upstream("account");
        const native = proxy();
        native.routeGateways(async id => {
            throw new Error(`The provider connection "${id}" of this model is no longer configured`);
        });
        const route = await native.route(account.url);
        const response = await fetch(`${route}/responses`, {method: "POST", body: create("gateway:removed:model")});
        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({
            error: {code: "gateway_not_configured", message: 'The provider connection "removed" of this model is no longer configured'},
        });
        expect(account.requests).toHaveLength(0);
    });

    it("answers on the account's websocket from the gateway, and leaves the connection to the account's own models", async () => {
        const messages: string[] = [];
        const server = createServer();
        const sockets = new WebSocketServer({server});
        cleanup.push(() => sockets.close());
        sockets.on("connection", socket =>
            socket.on("message", data => {
                messages.push(rawText(data));
                socket.send('{"type":"response.completed","response":{"id":"resp-account"}}');
            }),
        );
        const requests: Array<{headers: Record<string, unknown>; body: Record<string, unknown>}> = [];
        let status = 200;
        const gateway = createServer((request, response) => void (async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk));
            requests.push({headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8"))});
            if (status !== 200) {
                response.writeHead(status, {"content-type": "application/json"}).end('{"error":{"code":"invalid_api_key","message":"Bad key"}}');
                return;
            }
            response.writeHead(200, {"content-type": "text/event-stream"});
            // Events arrive split across chunks, as a network delivers them.
            response.write('event: response.created\ndata: {"type":"response.created","response":{"id":"resp-gateway"}}\n\ndata: {"type":"resp');
            response.end('onse.completed","response":{"id":"resp-gateway","usage":null}}\n\ndata: [DONE]\n\n');
        })());
        const gatewayUrl = await listen(gateway);
        const external = new ResponsesProxy("external");
        cleanup.push(() => external.close());
        const native = proxy();
        native.routeGateways(async id => {
            if (id !== "first") throw new Error(`The provider connection "${id}" of this model is no longer configured`);
            return external.route(`${gatewayUrl}/v1`, {authorization: "Bearer first-key"});
        });
        const route = (await native.route(await listen(server))).replace("http:", "ws:");

        const socket = new WebSocket(`${route}/responses`, {
            headers: {authorization: "Bearer account-token", "x-client-request-id": "thread-with-account"},
        });
        await once(socket, "open");
        const received: Array<Record<string, unknown>> = [];
        socket.on("message", data => received.push(JSON.parse(rawText(data))));
        const answers = async (count: number): Promise<Array<Record<string, unknown>>> => {
            await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(count));
            return received.splice(0);
        };

        socket.send(JSON.stringify({type: "response.create", model: "gateway:first:model", input: [message]}));
        // The answer names no response, so Codex sends its next request in full.
        expect(await answers(2)).toEqual([
            {type: "response.created", response: {id: "resp-gateway"}},
            {type: "response.completed", response: {id: "", usage: null}},
        ]);
        expect(requests[0]!.body).toEqual({model: "model", input: [message], stream: true});
        expect(requests[0]!.headers["authorization"]).toBe("Bearer first-key");
        expect(messages).toHaveLength(0);

        // A warm-up asks for no output and reaches no gateway.
        socket.send(JSON.stringify({type: "response.create", model: "gateway:first:model", input: [message], generate: false}));
        expect(await answers(2)).toEqual([
            {type: "response.created", response: {id: ""}},
            {type: "response.completed", response: {id: "", output: []}},
        ]);
        expect(requests).toHaveLength(1);

        // What a gateway refuses arrives as the same error a WebSocket upstream reports.
        status = 401;
        socket.send(JSON.stringify({type: "response.create", model: "gateway:first:model", input: [message]}));
        expect(await answers(1)).toEqual([{type: "error", status: 401, error: {code: "invalid_api_key", message: "Bad key"}}]);
        socket.send(JSON.stringify({type: "response.create", model: "gateway:removed:model", input: [message]}));
        expect(await answers(1)).toEqual([
            {
                type: "error",
                status: 400,
                error: {code: "gateway_not_configured", message: 'The provider connection "removed" of this model is no longer configured'},
            },
        ]);

        // The same connection still carries the account's own model to the account's upstream.
        socket.send(JSON.stringify({type: "response.create", model: "native:gpt-own", input: [message]}));
        expect(await answers(1)).toEqual([{type: "response.completed", response: {id: "resp-account"}}]);
        expect(messages.map(text => JSON.parse(text).model)).toEqual(["gpt-own"]);
        expect(socket.readyState).toBe(WebSocket.OPEN);
        expect(takeMoveToHttp("thread-with-account")).toBe(false);
        socket.close();
    });

    it("answers a gateway's model while the account's upstream refuses the account, then lets the upstream answer the handshake", async () => {
        // A signed-in account whose credential has lapsed: the upstream refuses every handshake.
        let handshakes = 0;
        const server = createServer();
        server.on("upgrade", (_request, socket) => {
            handshakes += 1;
            socket.end("HTTP/1.1 401 Unauthorized\r\nContent-Length: 8\r\nConnection: close\r\n\r\nrejected");
        });
        const requests: Array<Record<string, unknown>> = [];
        const gateway = createServer((request, response) => void (async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of request) chunks.push(Buffer.from(chunk));
            requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            response.writeHead(200, {"content-type": "text/event-stream"});
            response.end('data: {"type":"response.completed","response":{"id":"resp-gateway","usage":null}}\n\ndata: [DONE]\n\n');
        })());
        const gatewayUrl = await listen(gateway);
        const external = new ResponsesProxy("external");
        cleanup.push(() => external.close());
        const native = proxy();
        native.routeGateways(async () => external.route(`${gatewayUrl}/v1`, {authorization: "Bearer first-key"}));
        const route = (await native.route(await listen(server))).replace("http:", "ws:");
        const headers = {authorization: "Bearer lapsed-token", "x-client-request-id": "thread-with-lapsed-account"};

        const socket = new WebSocket(`${route}/responses`, {headers});
        cleanup.push(() => socket.terminate());
        await once(socket, "open");
        const received: Array<Record<string, unknown>> = [];
        socket.on("message", data => received.push(JSON.parse(rawText(data))));
        socket.send(JSON.stringify({type: "response.create", model: "gateway:first:model", input: [message]}));
        await vi.waitFor(() => expect(received).toEqual([{type: "response.completed", response: {id: "", usage: null}}]));
        expect(requests).toHaveLength(1);
        // The gateway's turn never reached the account's upstream.
        expect(handshakes).toBe(0);

        // The account's own model needs the upstream. Its refusal ends the connection, and the thread's
        // next handshake carries the upstream's status to Codex.
        socket.send(JSON.stringify({type: "response.create", model: "native:gpt-own", input: [message]}));
        const [code] = (await once(socket, "close")) as [number];
        expect(code).toBe(1011);
        expect(handshakes).toBe(1);
        const again = new WebSocket(`${route}/responses`, {headers});
        again.on("error", () => {});
        const [, rejected] = (await once(again, "unexpected-response")) as [unknown, {statusCode: number}];
        expect(rejected.statusCode).toBe(401);
        expect(takeMoveToHttp("thread-with-lapsed-account")).toBe(false);

        // The thread moves to the gateway's model: its connection is accepted again and the upstream is not asked.
        const moved = new WebSocket(`${route}/responses`, {headers});
        cleanup.push(() => moved.terminate());
        await once(moved, "open");
        const answered = once(moved, "message");
        moved.send(JSON.stringify({type: "response.create", model: "gateway:first:model", input: [message]}));
        expect(JSON.parse(rawText((await answered)[0] as RawData))).toEqual({type: "response.completed", response: {id: "", usage: null}});
        expect(handshakes).toBe(2);
    });

    it("refuses a websocket that carries no account, and knows that turn's move to HTTP as its own", async () => {
        const server = createServer();
        const sockets = new WebSocketServer({server});
        cleanup.push(() => sockets.close());
        const native = proxy();
        native.routeGateways(async () => "http://127.0.0.1:1/unused");
        const route = (await native.route(await listen(server))).replace("http:", "ws:");

        const anonymous = new WebSocket(`${route}/responses`, {headers: {"x-client-request-id": "thread-without-account"}});
        const [, rejected] = (await once(anonymous, "unexpected-response")) as [unknown, {statusCode: number}];
        expect(rejected.statusCode).toBe(426);
        expect(takeMoveToHttp("thread-without-account")).toBe(true);
        expect(takeMoveToHttp("thread-without-account")).toBe(false);
        expect(takeMoveToHttp("another-thread")).toBe(false);
    });
});

describe("an exhausted balance reported as HTTP 402", () => {
    // DeepSeek's response for an exhausted balance, as observed on 2026-11-05 (its docs say `unknown_error`).
    const deepSeekBody = JSON.stringify({
        error: {
            message: "Insufficient Balance (request_id: 944e5925-4ad9-4547-b1c0-b0ea8c802950)",
            type: "insufficient_balance_error",
            param: null,
            code: "invalid_request_error",
        },
    });
    const notice = "127.0.0.1 returned HTTP 402 Payment Required: Insufficient Balance (request_id: 944e5925-4ad9-4547-b1c0-b0ea8c802950)";
    function external(): ResponsesProxy {
        const value = new ResponsesProxy("external");
        cleanup.push(() => value.close());
        return value;
    }
    function diagnostics(calls: unknown[][]) {
        return calls
            .map(call => String(call[0]))
            .filter(line => line.startsWith(PROXY_DIAGNOSTIC_PREFIX))
            .map(line => JSON.parse(line.slice(PROXY_DIAGNOSTIC_PREFIX.length)));
    }

    it("reaches Codex as its usage-limit error naming the provider, and keeps the upstream status in the diagnostic", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const server = createServer((_request, response) =>
            response.writeHead(402, {"content-type": "application/json"}).end(deepSeekBody),
        );
        const route = await external().route(await listen(server));
        const response = await fetch(`${route}/responses`, {
            method: "POST",
            body,
        });
        expect(response.status).toBe(429);
        expect(response.headers.get("x-codex-promo-message")).toBe(notice);
        expect(await response.json()).toEqual({
            error: {type: "usage_limit_reached"},
        });
        await vi.waitFor(() =>
            expect(diagnostics(log.mock.calls).at(-1)).toMatchObject({
                phase: "completed",
                destination: "external",
                targetHost: "127.0.0.1",
                status: 402,
                forwardedStatus: 429,
            }),
        );
    });

    it("rewrites a rejected websocket handshake the same way", async () => {
        const server = createServer();
        server.on("upgrade", (_request, socket) =>
            socket.end(
                `HTTP/1.1 402 Payment Required\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(deepSeekBody)}\r\nConnection: close\r\n\r\n${deepSeekBody}`,
            ),
        );
        const route = await external().route(await listen(server));
        const client = new WebSocket(`${route.replace("http:", "ws:")}/responses`);
        cleanup.push(() => client.terminate());
        const result = await new Promise<{
            status: number | undefined;
            notice: string | string[] | undefined;
            body: string;
        }>((resolve, reject) => {
            client.on("error", reject);
            client.on("open", () => reject(new Error("Proxy accepted a rejected handshake")));
            client.on("unexpected-response", (_request, response) => {
                const chunks: Buffer[] = [];
                response.on("data", (data: Buffer) => chunks.push(data));
                response.on("end", () =>
                    resolve({
                        status: response.statusCode,
                        notice: response.headers["x-codex-promo-message"],
                        body: Buffer.concat(chunks).toString(),
                    }),
                );
            });
        });
        expect(result.status).toBe(429);
        expect(result.notice).toBe(notice);
        expect(JSON.parse(result.body)).toEqual({
            error: {type: "usage_limit_reached"},
        });
    });

    it("forwards a native 402 unchanged", async () => {
        const server = createServer((_request, response) => response.writeHead(402).end("payment required"));
        const route = await proxy().route(await listen(server));
        const response = await fetch(`${route}/responses`, {
            method: "POST",
            body,
        });
        expect(response.status).toBe(402);
        expect(await response.text()).toBe("payment required");
    });

    it("names the provider message from compressed, plain and non-ASCII bodies", () => {
        expect(paymentRequiredNotice("api.deepseek.com", gzipSync(deepSeekBody), "gzip", "application/json")).toBe(
            "api.deepseek.com returned HTTP 402 Payment Required: Insufficient Balance (request_id: 944e5925-4ad9-4547-b1c0-b0ea8c802950)",
        );
        expect(paymentRequiredNotice("gateway.example", Buffer.from("  balance\n exhausted "), undefined, "text/plain")).toBe(
            "gateway.example returned HTTP 402 Payment Required: balance exhausted",
        );
        expect(paymentRequiredNotice("gateway.example", Buffer.from(""), undefined, undefined)).toBe(
            "gateway.example returned HTTP 402 Payment Required",
        );
        expect(
            paymentRequiredNotice("gateway.example", Buffer.from('{"error":{"message":"余额不足"}}'), undefined, "application/json"),
        ).toBe(String.raw`gateway.example returned HTTP 402 Payment Required: \u4f59\u989d\u4e0d\u8db3`);
        expect(() => paymentRequiredNotice("gateway.example", Buffer.from("x"), "compress", undefined)).toThrow(
            "Unsupported upstream content-encoding: compress",
        );
    });
});

describe("request ingestion diagnostics", () => {
    /** A Responses request whose JSON is exactly `bytes` long. */
    function requestOfSize(bytes: number): Buffer {
        const frame = JSON.stringify({model: "m", input: [{type: "message", role: "user", content: [{type: "input_text", text: ""}]}]});
        return Buffer.from(frame.replace('"text":""', `"text":"${"x".repeat(bytes - frame.length)}"`));
    }

    function events(log: {mock: {calls: unknown[][]}}): Array<Record<string, any>> {
        return log.mock.calls.map(call => JSON.parse(String(call[0]).slice(PROXY_DIAGNOSTIC_PREFIX.length)));
    }

    it.each(["identity", "zstd"] as const)("forwards a %s request larger than 64 MiB whole", async encoding => {
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        let received = 0;
        let receivedEncoding: string | undefined;
        const upstream = createServer((request, response) => {
            receivedEncoding = request.headers["content-encoding"];
            request.on("data", (chunk: Buffer) => (received += chunk.length));
            request.on("end", () => response.end("{}"));
        });
        const route = await proxy().route(await listen(upstream));
        const body = requestOfSize(64 * 1024 * 1024 + 1);
        const sent = encoding === "zstd" ? zstdCompressSync(body) : body;
        const response = await fetch(`${route}/responses`, {
            method: "POST",
            headers: encoding === "zstd" ? {"content-encoding": "zstd"} : {},
            body: new Uint8Array(sent),
        });
        expect(response.status).toBe(200);
        // The proxy forwards the decoded JSON, so the upstream gets every byte and no content encoding.
        expect(received).toBe(body.length);
        expect(receivedEncoding).toBeUndefined();
        const completed = events(log).find(event => event.phase === "completed");
        expect(completed).toMatchObject({sentBytes: body.length, requestBody: {readBytes: sent.length, decodedBytes: body.length, encoding, complete: true}});
    });

    it.each([
        ["a body that does not decompress", {"content-encoding": "zstd"}, Buffer.from("not zstd"), "REQUEST_BODY_DECOMPRESS_FAILED", null],
        ["a body that is not JSON", {}, Buffer.from("{not json"), "REQUEST_BODY_PARSE_FAILED", 9],
    ] as const)("answers 400 with its own code for %s, without contacting the upstream", async (_name, headers, body, code, decodedBytes) => {
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        let contacted = false;
        const upstream = createServer((_request, response) => {
            contacted = true;
            response.end("unexpected");
        });
        const route = await proxy().route(await listen(upstream));
        const response = await fetch(`${route}/responses`, {method: "POST", headers, body: new Uint8Array(body)});
        expect(response.status).toBe(400);
        expect(await response.text()).toContain(code);
        expect(contacted).toBe(false);
        // The cause follows the step's code; a parser or decoder error has no transport code of its own.
        const failed = events(log).find(event => event.phase === "failed");
        expect(failed).toMatchObject({stage: "prepare_request", sentBytes: 0, forwardedStatus: 400, errors: [code, "UNKNOWN"], requestBody: {readBytes: body.length, decodedBytes, complete: true}});
    });

    it("reports an interrupted upload as a read failure with the bytes read", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const read = vi.spyOn(ProxyDiagnostics.prototype, "requestRead");
        const route = await proxy().route("http://127.0.0.1:1");
        const request = httpRequest(`${route}/responses`, {method: "POST", headers: {"content-length": "1024"}});
        request.on("error", () => {});
        request.flushHeaders();
        request.write("short body");
        await vi.waitFor(() => expect(read).toHaveBeenCalledWith(10));
        request.destroy();
        await vi.waitFor(() => {
            const events = log.mock.calls.map(call => JSON.parse(String(call[0]).slice(PROXY_DIAGNOSTIC_PREFIX.length)));
            const failed = events.find(event => event.phase === "failed");
            expect(failed).toMatchObject({stage: "read_request", sentBytes: 0, errors: ["REQUEST_BODY_READ_FAILED", "ECONNRESET"], requestBody: {declaredBytes: 1024, readBytes: 10, complete: false, aborted: true}});
        });
    });
});
