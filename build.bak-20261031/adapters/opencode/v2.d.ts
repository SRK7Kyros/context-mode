/**
 * OpenCode v2 plugin adapter for context-mode.
 *
 * The existing OpenCode integration (./plugin.ts) targets the v1 plugin
 * contract: a default export shaped `{ id, server: (input) => Promise<Hooks> }`.
 * The v2 host accepts ONLY `{ id, effect }` or `{ id, setup }`
 * (opencode-fork-v2: packages/core/src/plugin/module.ts), so a v1 `server`
 * factory is rejected with "Plugin must export a default definition with an id
 * and an effect or setup function."
 *
 * This module adapts the UNCHANGED v1 hooks onto the v2 domain surface. No hook
 * body is re-implemented; the adapter only translates payload shapes and the
 * registration call, exactly as the oh-my-opencode plugin does for its own v1
 * hooks (packages/omo-opencode/src/plugin/v2/register.ts).
 *
 * Key runtime facts this relies on (verified against the live v2 host):
 *   - `tool.hook("execute.before", cb)` hands `event.input` to the callback; the
 *     object is live, so writing `event.input = output.args` feeds mutated args
 *     back to the host. This is how v1 `output.args` mutation keeps working.
 *   - `tool.hook("execute.after", cb)` exposes `event.result`; assigning
 *     `event.result.content` feeds the mutated output back.
 *   - `session.hook("context", cb)` carries mutable `system[]` and `messages[]`,
 *     replacing v1 `experimental.chat.system.transform` and
 *     `experimental.chat.messages.transform`.
 *   - `session.hook("prompt", cb)` replaces v1 `chat.message`.
 *   - `session.hook("compaction", cb)` replaces v1
 *     `experimental.session.compacting`.
 *   - `event.subscribe()` replaces the v1 `event` hook.
 */
type V2Registration = {
    dispose: () => Promise<void>;
};
type V2Cleanup = () => Promise<void>;
type V2ToolEditor = {
    add(tool: {
        id?: string;
        name?: string;
        description: string;
        input: unknown;
        inputSchema?: unknown;
        execute: (...args: never[]) => unknown;
    }): void;
    list(): Array<{
        id: string;
        description: string;
        input: unknown;
    }>;
    update(id: string, update: (tool: {
        description: string;
        input: unknown;
    }) => void): void;
};
type V2SetupContext = {
    location: {
        directory: string;
        worktree?: string;
    };
    options?: Record<string, unknown>;
    session: {
        hook(name: string, cb: (event: never) => unknown): Promise<V2Registration>;
    };
    tool: {
        hook(name: string, cb: (event: never) => unknown): Promise<V2Registration>;
        transform(cb: (editor: V2ToolEditor) => unknown): Promise<V2Registration>;
    };
    event: {
        subscribe(options?: {
            signal?: AbortSignal;
        }): AsyncIterable<unknown>;
    };
};
/**
 * v2 entrypoint. Runs the untouched v1 hook factory and registers every hook on
 * the v2 domain surface, returning the cleanup that disposes them all.
 */
export declare function setup(ctx: V2SetupContext): Promise<V2Cleanup>;
export {};
