// `bun:ffi` for the Node build of the adapter. The bundled opencodex calls it only for Windows
// permission checks, and the Node build is for the platforms where Bun does not run.
function unavailable(name: string): never {
    throw new Error(`bun:ffi ${name} is not available on Node`);
}

export const dlopen = (): never => unavailable("dlopen");
export const ptr = (): never => unavailable("ptr");
export const read = new Proxy({}, {get: (_target, type) => () => unavailable(`read.${String(type)}`)});
