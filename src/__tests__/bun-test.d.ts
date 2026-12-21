// These suites compare protocol payloads against literals that are wider or narrower than the
// inferred subject type. bun:test types the expected value after the subject; these overloads
// accept any expected value so the test sources stay identical to upstream apart from the import.
import "bun:test";

declare module "bun:test" {
    interface Matchers<T> {
        toBe(expected: unknown): void;
        toEqual(expected: unknown): void;
        toStrictEqual(expected: unknown): void;
        toContain(expected: unknown): void;
        toContainEqual(expected: unknown): void;
        toMatchObject(expected: unknown): void;
    }
}
