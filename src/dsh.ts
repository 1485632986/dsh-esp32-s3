/**
 * Narrow DSH coupling adapter (窄耦合适配层).
 *
 * This is the ONLY module allowed to import DSH runtime packages. Plugin logic
 * depends on the structural interfaces declared here, so the rest of the code
 * stays runnable outside a live DSH Host (standalone doctor runs, tests).
 *
 * Architectural constraint: the plugin never reimplements KiCad installation,
 * schematic editing, or generic ERC/DRC — those belong to the `LuYanFCP/dsh-kicad`
 * base plugin. This adapter only detects whether that base is active.
 */

import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context, Disposable } from '@deepseek-ai/cordis'
import {
  collectStandaloneBaseEvidence,
  type BaseEvidence,
  type CheckResult,
  type CommandSpec,
  type SkillSpec,
} from './plugins/env-doctor.js'

/** Structural tool registration input produced by plugin modules. */
export interface ToolRegistration {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render?: (args: Record<string, unknown>, value: never) => Array<{ type: 'text'; text: string }>
  }
  execute: (args: Record<string, unknown>, exec: { signal: AbortSignal; agent?: unknown }) => Promise<unknown>
}

/** Runtime-probed facts about the dsh-kicad base, one row per probe. */
export type { BaseEvidence }

/**
 * The one runtime dependency this plugin borrows from the Host. Resolved from
 * the dsh installation itself (never bundled), so `defineTool` output matches
 * the running registry exactly.
 */
interface DshToolsModule {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- adapter boundary into the host's own types
  defineTool: (definition: any) => unknown
}

let cachedDshTools: DshToolsModule | undefined

/**
 * Resolve `@deepseek-ai/dsh-tools` from the running dsh installation.
 *
 * A bundle linked from a workspace cannot `import` packages that live in the
 * dsh installation's `node_modules`, so the adapter resolves them through the
 * Host's own module tree (DSH_INSTALL_DIR or the Host entry script) and falls
 * back to a locally installed copy.
 * @returns the host's tools module.
 * @throws when no anchor resolves it.
 */
function loadDshTools(): DshToolsModule {
  if (cachedDshTools) return cachedDshTools
  const attempts: string[] = []
  const dirAnchors = [process.env.DSH_INSTALL_DIR].filter((anchor): anchor is string => Boolean(anchor))
  const fileAnchors = [process.argv[1]].filter((anchor): anchor is string => Boolean(anchor))
  // Packaged Desktop layout fallback: <install root>/resources/app.asar/dsh.
  const execDir = path.dirname(process.execPath)
  dirAnchors.push(path.join(execDir, 'resources', 'app.asar', 'dsh'))
  const tryAnchor = (filename: string): DshToolsModule => {
    const mod = createRequire(filename)('@deepseek-ai/dsh-tools') as DshToolsModule
    if (typeof mod?.defineTool !== 'function') throw new Error('module resolved without defineTool')
    return mod
  }
  for (const dir of dirAnchors) {
    try {
      const mod = tryAnchor(path.join(dir, 'probe.js'))
      return (cachedDshTools = mod)
    } catch (error) {
      attempts.push(`${dir}: ${String(error)}`)
    }
  }
  for (const file of fileAnchors) {
    try {
      const mod = tryAnchor(file)
      return (cachedDshTools = mod)
    } catch (error) {
      attempts.push(`${file}: ${String(error)}`)
    }
  }
  try {
    const mod = tryAnchor(path.join(path.dirname(fileURLToPath(import.meta.url)), 'probe.js'))
    return (cachedDshTools = mod)
  } catch (error) {
    attempts.push(`own package: ${String(error)}`)
  }
  throw new Error(`dsh-esp32-s3: cannot resolve @deepseek-ai/dsh-tools from the dsh installation (${attempts.join('; ')})`)
}

/** Minimal registration surface plugin modules may use. */
export interface DshAdapter {
  /** Register a model-facing tool on `ctx.tools` (typed through `defineTool`). */
  registerTool(spec: ToolRegistration): Disposable
  /** Register a human slash command on `ctx.commands`. */
  registerCommand(spec: CommandSpec): Disposable
  /** Register an embedded runtime skill on `ctx.skills`. */
  registerSkill(spec: SkillSpec): Disposable
  /** Probe the live runtime for an activated `dsh-kicad` base (or its KiCad tools). */
  probeBase(): BaseEvidence[]
  /** The plugin rows the loader installed this bundle as (diagnostics only). */
  hostRows(): string[]
}

/** Identifier shape accepted as a tool name; rejects prose such as `description`. */
const TOOL_NAME_SHAPE = /^[a-z0-9_.:-]+$/i
/** This plugin's own tools are never evidence for the LuYanFCP/dsh-kicad base. */
const OWN_TOOL_NAME_PREFIX = 'esp32s3_'

/**
 * Names of a tool listing result, tolerating arrays, maps and plain records.
 *
 * Only each definition's top-level identifier fields (`name` / `id`) and map
 * keys are collected — never arbitrary nested strings — so `description`
 * prose mentioning "dsh-kicad" cannot leak into the name list. Every candidate
 * must match the identifier shape, and this plugin's own `esp32s3_*` tools are
 * excluded: they can never prove the base is active.
 * @param value - raw listing returned by a tools registry accessor.
 * @param depth - recursion guard.
 * @returns filtered candidate tool names (callers dedupe).
 */
export function extractNames(value: unknown, depth = 0): string[] {
  if (value == null || depth > 3) return []
  const accept = (raw: string): string | undefined => {
    const name = raw.trim()
    if (!TOOL_NAME_SHAPE.test(name)) return undefined
    if (name.toLowerCase().startsWith(OWN_TOOL_NAME_PREFIX)) return undefined
    return name
  }
  if (typeof value === 'string') {
    // Shape tolerance for `string[]` name listings; prose never passes.
    const name = accept(value)
    return name ? [name] : []
  }
  if (Array.isArray(value)) return value.flatMap(item => extractNames(item, depth + 1))
  if (value instanceof Map) {
    const names: string[] = []
    for (const [key, item] of value) {
      if (typeof key === 'string') {
        const name = accept(key)
        if (name) names.push(name)
      }
      names.push(...extractNames(item, depth + 1))
    }
    return names
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const names: string[] = []
    let isDefinition = false
    for (const field of ['name', 'id'] as const) {
      const candidate = record[field]
      if (typeof candidate === 'string') {
        const name = accept(candidate)
        if (name) {
          names.push(name)
          isDefinition = true
        }
      }
    }
    // A definition contributes only its own top-level identifiers; group
    // containers (no usable name/id) are traversed to reach nested entries.
    if (!isDefinition) {
      for (const item of Object.values(record)) names.push(...extractNames(item, depth + 1))
    }
    return names
  }
  return []
}

/**
 * List tool names visible to the live tools registry.
 * @param ctx - registrant context carrying `ctx.tools`.
 * @returns the discovered external names, a probe note, and whether any
 *          enumeration accessor actually ran (never throws).
 */
function probeRuntimeToolNames(ctx: Context): { names: string[]; detail: string; probed: boolean } {
  const tools = (ctx as unknown as { tools?: { definitions?: unknown; schemas?: unknown } }).tools
  if (!tools) return { names: [], detail: 'ctx.tools is unavailable in this context', probed: false }
  const attempts: string[] = []
  let anyAccessorRan = false
  for (const accessor of ['definitions', 'schemas'] as const) {
    const fn = (tools as Record<string, unknown>)[accessor]
    if (typeof fn !== 'function') continue
    try {
      const names = extractNames((fn as (scope?: unknown) => unknown).call(tools, undefined))
      anyAccessorRan = true
      if (names.length > 0) {
        return { names: [...new Set(names)], detail: `${accessor}() listed ${names.length} external tool name(s)`, probed: true }
      }
      attempts.push(`${accessor}(): no external tool names`)
    } catch (error) {
      attempts.push(`${accessor}(): ${String(error)}`)
    }
  }
  return {
    names: [],
    detail: attempts.join('; ') || 'no enumeration accessor on ctx.tools',
    probed: anyAccessorRan,
  }
}

/**
 * List plugin row names known to the Cordis registry (best-effort).
 * @param ctx - registrant context carrying `ctx.registry`.
 * @returns the discovered row names plus a probe note (never throws).
 */
function probeCordisRows(ctx: Context): { names: string[]; detail: string } {
  try {
    const registry = (ctx as unknown as { registry?: unknown }).registry
    let source: Iterable<unknown> | undefined
    if (registry != null && typeof (registry as Record<symbol, unknown>)[Symbol.iterator] === 'function') {
      source = registry as Iterable<unknown>
    } else if (registry != null && typeof (registry as { entries?: unknown }).entries === 'function') {
      source = (registry as { entries: () => Iterable<unknown> }).entries()
    }
    const names: string[] = []
    if (source) {
      let scanned = 0
      for (const entry of source) {
        const key: unknown = Array.isArray(entry) ? entry[0] : entry
        const holder = key as { fiber?: { name?: unknown }; runtime?: { name?: unknown }; name?: unknown }
        const name = holder?.fiber?.name ?? holder?.runtime?.name ?? holder?.name
        if (typeof name === 'string') names.push(name)
        // Safety cap on ITERATIONS only — never truncate the collected tail:
        // freshly installed bundles append their rows at the END of the
        // registry, and a name-count cutoff made them invisible.
        scanned += 1
        if (scanned >= 5000) break
      }
    }
    return {
      names: [...new Set(names)],
      detail: names.length > 0 ? `registry listed ${names.length} rows` : 'registry yielded no row names',
    }
  } catch (error) {
    return { names: [], detail: `registry scan failed: ${String(error)}` }
  }
}

/**
 * Build the adapter bound to one live Cordis context.
 * @param ctx - plugin context provided by the loader.
 * @returns the narrow registration and probe surface.
 */
export function createDshAdapter(ctx: Context): DshAdapter {
  return {
    registerTool(spec) {
      return ctx.tools.register(loadDshTools().defineTool({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        output: {
          schema: spec.output.schema,
          render: spec.output.render as never,
        },
        execute: spec.execute as never,
      }))
    },
    registerCommand(spec) {
      return ctx.commands.register(spec)
    },
    registerSkill(spec) {
      return ctx.skills.register(spec)
    },
    probeBase() {
      const evidence: BaseEvidence[] = []
      const tools = probeRuntimeToolNames(ctx)
      const kicadTools = tools.names.filter(name => /kicad/i.test(name))
      evidence.push({
        source: 'runtime-tools',
        positive: kicadTools.length > 0 ? true : tools.probed ? false : null,
        // Only matching tool NAMES are listed — never description prose.
        detail: kicadTools.length > 0
          ? `tools matching /kicad/i: ${kicadTools.join(', ')}`
          : tools.probed
            ? `no external tool name matches /kicad/i (${tools.detail})`
            : `runtime tool registry not probed (${tools.detail})`,
      })
      const rows = probeCordisRows(ctx)
      const kicadRows = rows.names.filter(name => /kicad/i.test(name))
      evidence.push({
        source: 'cordis-registry',
        positive: kicadRows.length > 0 ? true : rows.names.length > 0 ? false : null,
        detail: kicadRows.length > 0
          ? `plugin rows matching /kicad/i: ${kicadRows.join(', ')}`
          : `no plugin row matches /kicad/i (${rows.detail})`,
      })
      evidence.push(...collectStandaloneBaseEvidence())
      return evidence
    },
    hostRows() {
      return ['dsh-esp32-s3']
    },
  }
}

/** Re-exported so plugin modules can type registration specs without importing DSH. */
export type { CheckResult }
