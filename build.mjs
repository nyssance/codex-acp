import {join} from 'node:path';

for (const options of [
    {
        entrypoints: ['src/index.ts'],
        target: 'bun',
        naming: 'index.js',
        external: ['@openai/codex'],
    },
    // For the platforms where Bun does not run. The Bun modules that the bundled opencodex imports
    // resolve to their Node counterparts in src/alwith/node; its `Bun` global is installed by the entry.
    {
        entrypoints: ['src/index.node.ts'],
        target: 'node',
        naming: 'index.node.js',
        external: ['@openai/codex'],
        plugins: [
            {
                name: 'bun-modules-on-node',
                setup(build) {
                    build.onResolve({filter: /^bun:(sqlite|ffi)$/}, ({path}) => ({
                        path: join(import.meta.dir, 'src/alwith/node', `${path.slice('bun:'.length)}.ts`),
                    }));
                },
            },
        ],
    },
    {
        entrypoints: ['src/client/index.ts'],
        target: 'browser',
        naming: 'client.js',
        external: ['@alwith/api', '@alwith/api/*', '@agentclientprotocol/sdk', '@agentclientprotocol/sdk/*'],
    },
]) {
    const result = await Bun.build({
        ...options,
        outdir: 'dist',
        format: 'esm',
    });
    if (!result.success) throw new AggregateError(result.logs, `Build failed: ${options.entrypoints[0]}`);
}
