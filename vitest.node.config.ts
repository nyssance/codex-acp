import {join} from "node:path";
import {defineConfig} from "vitest/config";

// The unit tests on Node without JIT, as the Node build runs where Bun does not: `bun:` modules and the
// `Bun` global come from src/alwith/node, exactly as build.mjs and src/index.node.ts wire them.
// Run it with Node itself, since `bun run` puts Bun in place of `node` here (bunfig.toml, `run.bun`):
//   node node_modules/vitest/vitest.mjs run --config vitest.node.config.ts
export default defineConfig({
    resolve: {
        alias: {
            "bun:sqlite": join(import.meta.dirname, "src/alwith/node/sqlite.ts"),
            "bun:ffi": join(import.meta.dirname, "src/alwith/node/ffi.ts"),
        },
    },
    test: {
        pool: "forks",
        execArgv: ["--jitless"],
        include: ["src/__tests__/**/*.test.ts"],
        exclude: [
            "src/__tests__/integration/**",
            "src/__tests__/CodexACPAgent/e2e/**",
            "src/__tests__/CodexACPAgent/CodexAcpClient.test.ts",
            "src/__tests__/CodexACPAgent/mcp-session.test.ts",
            "src/__tests__/CodexACPAgent/mcp-config-merge.test.ts",
            // Starts the running interpreter on TypeScript source with extensionless imports, which only Bun loads.
            "src/__tests__/CodexErrorExplanations.test.ts",
        ],
        setupFiles: ["./src/alwith/node/install.ts", "./src/__tests__/native-catalog-setup.ts"],
    },
});
