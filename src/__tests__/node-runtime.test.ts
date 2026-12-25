import {mkdtemp, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, expect, it} from "vitest";
import {Bun as BunOnNode} from "../alwith/node/bun";
import {dlopen} from "../alwith/node/ffi";
import {Database} from "../alwith/node/sqlite";

let directory: string;

beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "codex-acp-node-"));
});

afterEach(async () => {
    await rm(directory, {recursive: true, force: true});
});

it("hashes with SHA-256 where the digest is defined, and stably where it is a key", () => {
    const abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect(BunOnNode.SHA256.hash("abc", "hex")).toBe(abc);
    expect(new BunOnNode.CryptoHasher("sha256").update("a").update("b").update("c").digest("hex")).toBe(abc);
    expect(BunOnNode.hash("abc")).toBe(BunOnNode.hash("abc"));
    expect(BunOnNode.hash("abc")).not.toBe(BunOnNode.hash("abd"));
});

it("reports a syntax error without running the code", () => {
    const transpiler = new BunOnNode.Transpiler({loader: "js"});
    expect(() => transpiler.scan("async function f() {\nawait g(); globalThis.ran = true\n}")).not.toThrow();
    expect(() => transpiler.scan("async function f() {\ngit status\n}")).toThrow(SyntaxError);
    expect("ran" in globalThis).toBe(false);
});

it("reads a file's size and text", async () => {
    const path = join(directory, "state.json");
    await writeFile(path, "héllo");
    expect(BunOnNode.file(path).size).toBe(6);
    expect(await BunOnNode.file(path).text()).toBe("héllo");
});

it("runs a command to its end and reports a timeout", async () => {
    const done = BunOnNode.spawnSync([process.execPath, "-e", "process.stdout.write('out')"], {stdout: "pipe", stderr: "pipe"});
    expect({success: done.success, exitCode: done.exitCode, timedOut: done.exitedDueToTimeout, stdout: done.stdout.toString()}).toEqual({
        success: true,
        exitCode: 0,
        timedOut: false,
        stdout: "out",
    });
    const late = BunOnNode.spawnSync([process.execPath, "-e", "setInterval(() => {}, 1000)"], {stdout: "pipe", stderr: "ignore", timeout: 200});
    expect({success: late.success, timedOut: late.exitedDueToTimeout}).toEqual({success: false, timedOut: true});
    expect(() => BunOnNode.spawnSync([join(directory, "absent")])).toThrow();

    const child = BunOnNode.spawn([process.execPath, "-e", "process.stdin.pipe(process.stdout)"], {stdin: Buffer.from("echo"), stdout: "pipe", stderr: "ignore"});
    expect(await new Response(child.stdout).text()).toBe("echo");
    expect(await child.exited).toBe(0);
});

it("opens SQLite as bun:sqlite does and names its failures", () => {
    const path = join(directory, "lock.sqlite");
    expect(() => new Database(path, {create: false, readwrite: true})).toThrow(expect.objectContaining({code: "SQLITE_CANTOPEN"}));

    const first = new Database(path, {create: true});
    first.exec("CREATE TABLE meta(name TEXT PRIMARY KEY, value BLOB)");
    first.query("INSERT INTO meta VALUES ('secret', ?)").run(new Uint8Array([1, 2]));
    expect(first.query("SELECT value FROM meta WHERE name = ?").get("secret")).toEqual({value: new Uint8Array([1, 2])});
    expect(first.query("SELECT value FROM meta WHERE name = ?").get("absent")).toBeNull();
    expect(first.query("SELECT name FROM meta").all()).toEqual([{name: "secret"}]);

    const second = new Database(path, {create: false, readwrite: true});
    first.exec("BEGIN IMMEDIATE");
    second.exec("PRAGMA busy_timeout = 0");
    expect(() => second.exec("BEGIN IMMEDIATE")).toThrow(expect.objectContaining({code: "SQLITE_BUSY"}));
    first.exec("ROLLBACK");
    first.close();
    second.close();
});

it("refuses what only Bun has", () => {
    expect(() => dlopen()).toThrow("bun:ffi dlopen is not available on Node");
    expect(() => BunOnNode.serve()).toThrow("Bun.serve is not available on Node");
    expect(() => new BunOnNode.Image(new Uint8Array()).metadata()).toThrow("globalThis.alwithHost.image");
});
