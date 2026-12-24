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
// The published package ships only the compiled adapter (no src/), so this imports next to build/.
import { ContextModePlugin } from "./plugin.js";
const createContextModePlugin = ContextModePlugin;
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
/**
 * Extract the model-facing text from a v2 tool result the same way OMO's tool
 * adapter does: prefer `content` parts, fall back to `output`.
 */
function contentText(content) {
    if (typeof content === "string")
        return content;
    if (!Array.isArray(content))
        return "";
    return content
        .filter((part) => isRecord(part) && part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n");
}
// ── adapters: v2 event -> v1 hook call -> write back ───────
/** v1 `tool.execute.before`: deny by throwing, mutate args in place. */
function createToolBeforeAdapter(hooks) {
    return async (event) => {
        const handler = hooks["tool.execute.before"];
        if (!handler)
            return;
        const output = { args: isRecord(event.input) ? event.input : {} };
        await handler({ tool: event.tool, sessionID: event.sessionID, callID: event.id }, output);
        event.input = output.args;
    };
}
/** v1 `tool.execute.after`: session/usage capture; may rewrite the output text. */
function createToolAfterAdapter(hooks) {
    return async (event) => {
        if (event.status !== "completed")
            return;
        const handler = hooks["tool.execute.after"];
        if (!handler)
            return;
        const result = isRecord(event.result) ? event.result : {};
        const fromContent = contentText(result.content);
        const initial = fromContent !== "" ? fromContent : typeof result.output === "string" ? result.output : "";
        const output = {
            title: typeof result.title === "string" ? result.title : "",
            output: initial,
            metadata: isRecord(result.metadata) ? result.metadata : {},
        };
        await handler({ tool: event.tool, sessionID: event.sessionID, callID: event.id, args: event.input }, output);
        result.title = output.title;
        result.metadata = output.metadata;
        if (output.output !== initial) {
            result.content = output.output === "" ? [] : [{ type: "text", text: output.output }];
        }
        event.result = result;
    };
}
/** v1 `tool` record -> v2 editor.add (id/name both required by the host). */
function createToolTransformAdapter(hooks) {
    return (editor) => {
        for (const [name, definition] of Object.entries(hooks.tool ?? {})) {
            const def = definition;
            const input = argsToJsonSchema(def.args);
            editor.add({
                id: name,
                name,
                description: def.description,
                input,
                inputSchema: input,
                execute: def.execute,
            });
        }
    };
}
/**
 * v1 `experimental.chat.system.transform` -> v2 `session.hook("context")`.
 * v2 hands `system` as `SystemPart[]`; the v1 hook reads/writes `string[]`.
 * Splice positions are preserved by mapping indices one-to-one.
 */
function createSystemTransformAdapter(hooks) {
    return async (event) => {
        const handler = hooks["experimental.chat.system.transform"];
        if (!handler)
            return;
        const strings = event.system.map((part) => (typeof part.text === "string" ? part.text : ""));
        const output = { system: strings };
        // The host sends what it sends; the v1 handler declares the strict shape.
        await handler({ sessionID: event.sessionID, model: event.model }, output);
        if (output.system !== strings) {
            event.system.length = 0;
            for (const text of output.system)
                event.system.push({ type: "text", text });
        }
    };
}
/** v1 `chat.message` -> v2 `session.hook("prompt")`. */
function createChatMessageAdapter(hooks) {
    return async (event) => {
        const handler = hooks["chat.message"];
        if (!handler)
            return;
        const text = event.prompt?.text ?? "";
        const output = { parts: [{ type: "text", text }] };
        await handler({ sessionID: event.sessionID, messageID: event.messageID }, output);
    };
}
/** v1 `experimental.session.compacting` -> v2 `session.hook("compaction")`. */
function createCompactingAdapter(hooks) {
    return async (event) => {
        const handler = hooks["experimental.session.compacting"];
        if (!handler)
            return;
        const output = { context: [] };
        const snapshot = await handler({ sessionID: event.sessionID }, output);
        // The handler returns the resume snapshot and also pushes it onto output.context, so
        // entry !== snapshot drops that duplicate. Re-including it doubled the compaction summary,
        // which then exceeded the model's compaction ceiling and re-triggered compaction forever.
        const injected = output.context.filter((entry) => typeof entry === "string" && entry.length > 0 && entry !== snapshot);
        const parts = [
            ...(typeof snapshot === "string" && snapshot ? [snapshot] : []),
            ...injected,
        ];
        if (parts.length > 0) {
            event.result = { summary: parts.join("\n\n") };
        }
    };
}
/** v1 `event` hook -> v2 `event.subscribe()` stream. */
function startEventSubscription(hooks, ctx) {
    const controller = new AbortController();
    const handler = hooks.event;
    if (!handler)
        return { abort: () => controller.abort() };
    const stream = ctx.event.subscribe({ signal: controller.signal });
    void (async () => {
        try {
            for await (const event of stream) {
                await handler({ event });
            }
        }
        catch {
            // Stream torn down by abort during cleanup or host shutdown.
        }
    })();
    return { abort: () => controller.abort() };
}
// ── json-schema bridge ─────────────────────────────────────
// context-mode declares tool args as zod v3 shapes (converted to v4 by the
// existing adapter). The v2 editor wants a JSON schema. Reuse the same
// converter the v1 adapter exports when present, otherwise pass through.
function argsToJsonSchema(args) {
    try {
        const maybe = args;
        if (maybe && typeof maybe.toJSONSchema === "function") {
            const schema = maybe.toJSONSchema();
            if (isRecord(schema))
                return schema;
        }
    }
    catch {
        // fall through to a permissive object schema
    }
    return { type: "object", additionalProperties: true };
}
// ── setup ──────────────────────────────────────────────────
/**
 * v2 entrypoint. Runs the untouched v1 hook factory and registers every hook on
 * the v2 domain surface, returning the cleanup that disposes them all.
 */
export async function setup(ctx) {
    const hooks = await createContextModePlugin({ directory: ctx.location.directory });
    const registrations = [];
    const record = async (registration) => {
        registrations.push(await registration);
    };
    await record(ctx.tool.hook("execute.before", createToolBeforeAdapter(hooks)));
    await record(ctx.tool.hook("execute.after", createToolAfterAdapter(hooks)));
    await record(ctx.tool.transform(createToolTransformAdapter(hooks)));
    await record(ctx.session.hook("context", createSystemTransformAdapter(hooks)));
    await record(ctx.session.hook("prompt", createChatMessageAdapter(hooks)));
    await record(ctx.session.hook("compaction", createCompactingAdapter(hooks)));
    const subscription = startEventSubscription(hooks, ctx);
    return async () => {
        subscription.abort();
        for (const registration of registrations)
            await registration.dispose();
    };
}
