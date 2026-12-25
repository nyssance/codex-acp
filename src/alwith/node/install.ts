import {fetch as fetchOnHttp} from "@whatwg-node/node-fetch";
import {Bun} from "./bun";

type Init = NonNullable<Parameters<typeof fetchOnHttp>[1]>;

// Node's own `fetch` parses HTTP with WebAssembly, which a build without JIT does not have; this one is on `node:http`.
// @whatwg-node/node-fetch 0.9.5 writes `content-length` and its default headers into the headers it is given,
// so a caller that sends one headers object twice would send the first body's length again. It gets a copy.
const fetch = (input: string | URL, init?: Init): ReturnType<typeof fetchOnHttp> =>
    fetchOnHttp(input, init === undefined ? undefined : {...init, headers: new Headers(init.headers as ConstructorParameters<typeof Headers>[0])});

Object.assign(globalThis, {Bun, fetch});
