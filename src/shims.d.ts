/**
 * Compile-time shims for the DSH runtime packages.
 *
 * The Host resolves `@deepseek-ai/cordis` and `@deepseek-ai/dsh-tools` from the
 * dsh installation at runtime (Host-only bundles declare no dependencies), so
 * these declarations only exist to type-check this plugin's narrow adapter.
 * Keep them minimal: every widening here weakens the adapter boundary.
 */

declare module '@deepseek-ai/cordis' {
  export type Disposable = () => unknown

  export type Effect =
    | Disposable
    | Iterable<Disposable, void, unknown>
    | Promise<Disposable>
    | AsyncIterable<Disposable, void, unknown>

  export interface Context {
    /** Register a cleanup-aware effect on the owning fiber; returns a single-shot disposer. */
    effect(execute: () => Effect): Disposable
    /** Tool registry (`@deepseek-ai/dsh-tools`). */
    tools: {
      register(definition: unknown): Disposable
      definitions?: (scope?: unknown, toolSet?: unknown) => unknown
      schemas?: (scope?: unknown, toolSet?: unknown) => unknown
    }
    /** Human slash-command registry (`@deepseek-ai/dsh-commands`). */
    commands: {
      register(definition: {
        name: string
        description: string
        input?: { hint?: string; attachments?: boolean }
        handler: (invocation: {
          agent?: unknown
          rawInput: string
          attachments?: readonly unknown[]
        }) => { kind: 'success' | 'error'; text?: string } | Promise<{ kind: 'success' | 'error'; text?: string }>
      }): Disposable
    }
    /** Skill registry (`@deepseek-ai/dsh-skill`). */
    skills: {
      register(definition: {
        name: string
        description: string
        whenToUse?: string
        content: string
        source?: string
        path?: string
        resourceBase?: { kind: string; path?: string; url?: string; description?: string }
        invocation?: { modelInvocable: boolean; userInvocable: boolean }
      }): Disposable
    }
  }
}

declare module '@deepseek-ai/dsh-tools' {
  export interface ToolExec {
    signal: AbortSignal
    agent?: unknown
    log?: unknown
  }

  export interface ToolRenderBlock {
    type: 'text'
    text: string
  }

  /** Structural shape accepted by `defineTool`; the DSL widens unknown keys. */
  export interface ToolSpec {
    name: string
    description: string
    parameters: Record<string, unknown>
    output: {
      schema: Record<string, unknown>
      render?: (args: Record<string, unknown>, value: never) => ToolRenderBlock[]
    }
    execute: (args: never, exec: ToolExec) => unknown | Promise<unknown>
    presentCall?: (args: Record<string, unknown>) => unknown
  }

  /** Build a typed tool definition for `ctx.tools.register()`. */
  export function defineTool<T extends ToolSpec>(definition: T): T
}
