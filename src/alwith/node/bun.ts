// The `Bun` global that the Node build of the adapter installs. It carries exactly the members
// that the bundled opencodex translation core reads, each on the Node API with the same result.
import {spawn as spawnChild, spawnSync as spawnChildSync, type StdioOptions} from "node:child_process";
import {createHash} from "node:crypto";
import {statSync} from "node:fs";
import {readFile} from "node:fs/promises";
import {Readable} from "node:stream";
import {setTimeout as sleep} from "node:timers/promises";
import {Script} from "node:vm";

type Bytes = string | NodeJS.ArrayBufferView;

/** What the embedding application supplies: Node has no image codec, and a build without JIT has no WebAssembly either. */
export interface AlwithHostImage {
    metadata(input: Uint8Array): Promise<{width: number; height: number}>;
    /** Decodes `input`, scales it to `width` x `height` when both are given, and returns a JPEG. */
    jpeg(input: Uint8Array, options: {width: number | null; height: number | null; quality: number}): Promise<Uint8Array>;
}

declare global {
    var alwithHost: {image: AlwithHostImage} | undefined;
}

function hostImage(): AlwithHostImage {
    const host = globalThis.alwithHost;
    if (host === undefined) throw new Error("Images need `globalThis.alwithHost.image`, which the embedding application sets before it loads the adapter");
    return host.image;
}

class Image {
    private readonly input: Uint8Array;
    private size: {width: number; height: number} | null = null;
    private quality: number | null = null;

    constructor(input: Uint8Array) {
        this.input = input;
    }

    metadata(): Promise<{width: number; height: number}> {
        return hostImage().metadata(this.input);
    }

    resize(width: number, height: number): this {
        this.size = {width, height};
        return this;
    }

    jpeg(options: {quality: number}): this {
        this.quality = options.quality;
        return this;
    }

    async toBuffer(): Promise<Uint8Array> {
        if (this.quality === null) throw new Error("Only JPEG output is available on Node");
        return hostImage().jpeg(this.input, {width: this.size?.width ?? null, height: this.size?.height ?? null, quality: this.quality});
    }
}

class CryptoHasher {
    private readonly state;

    constructor(algorithm: string) {
        this.state = createHash(algorithm);
    }

    update(data: Bytes): this {
        this.state.update(data);
        return this;
    }

    digest(encoding: "hex" | "base64"): string {
        return this.state.digest(encoding);
    }
}

class Transpiler {
    constructor(options: {loader: string}) {
        if (options.loader !== "js") throw new Error(`Only the "js" loader is available on Node, not "${options.loader}"`);
    }

    /** Throws the syntax error of `code`; nothing is run. */
    scan(code: string): void {
        new Script(code);
    }
}

interface SpawnOptions {
    env?: Record<string, string | undefined>;
    stdin?: "ignore" | "pipe" | Uint8Array;
    stdout?: "pipe" | "ignore";
    stderr?: "pipe" | "ignore";
    timeout?: number;
    windowsHide?: boolean;
}

/** Bun pipes the stderr of `spawnSync` and inherits that of `spawn` when the caller names neither. */
function stdio(options: SpawnOptions, stderr: "pipe" | "inherit"): StdioOptions {
    return [options.stdin instanceof Uint8Array ? "pipe" : (options.stdin ?? "ignore"), options.stdout ?? "pipe", options.stderr ?? stderr];
}

function spawnSync(command: string[], options: SpawnOptions = {}) {
    const [file, ...args] = command;
    if (file === undefined) throw new Error("spawnSync needs a command");
    const result = spawnChildSync(file, args, {
        env: options.env,
        input: options.stdin instanceof Uint8Array ? options.stdin : undefined,
        stdio: stdio(options, "pipe"),
        timeout: options.timeout,
        windowsHide: options.windowsHide,
    });
    const timedOut = result.error !== undefined && "code" in result.error && result.error.code === "ETIMEDOUT";
    if (result.error !== undefined && !timedOut) throw result.error;
    return {
        success: result.status === 0,
        exitCode: result.status,
        exitedDueToTimeout: timedOut,
        stdout: result.stdout,
        stderr: result.stderr,
    };
}

function spawn(command: string[], options: SpawnOptions = {}) {
    const [file, ...args] = command;
    if (file === undefined) throw new Error("spawn needs a command");
    const child = spawnChild(file, args, {env: options.env, stdio: stdio(options, "inherit"), windowsHide: options.windowsHide});
    const exited = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", code => resolve(code));
    });
    if (options.stdin instanceof Uint8Array) {
        if (child.stdin === null) throw new Error("The child has no stdin to write to");
        child.stdin.end(options.stdin);
    }
    return {
        exited,
        stdout: child.stdout === null ? null : (Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>),
        kill: () => child.kill(),
        unref: () => child.unref(),
    };
}

export const Bun = {
    CryptoHasher,
    Image,
    Transpiler,
    SHA256: {
        hash: (data: Bytes, encoding: "hex" | "base64"): string => createHash("sha256").update(data).digest(encoding),
    },
    /** A 64-bit digest for in-memory keys. Bun's is Wyhash; opencodex only compares these within one process. */
    hash: (data: Bytes): bigint => createHash("sha256").update(data).digest().readBigUInt64LE(0),
    file: (path: string) => ({
        get size(): number {
            return statSync(path).size;
        },
        text: (): Promise<string> => readFile(path, "utf8"),
    }),
    sleep: (milliseconds: number): Promise<void> => sleep(milliseconds),
    sleepSync: (milliseconds: number): void => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
    },
    spawn,
    spawnSync,
    /** Listening is asynchronous on Node; the adapter's own Claude sign-in listens with `node:http` and nothing else serves. */
    serve: (): never => {
        throw new Error("Bun.serve is not available on Node");
    },
};
