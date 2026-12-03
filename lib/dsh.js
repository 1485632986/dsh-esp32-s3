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
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectStandaloneBaseEvidence, } from './plugins/env-doctor.js';
let cachedDshTools;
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
function loadDshTools() {
    if (cachedDshTools)
        return cachedDshTools;
    const attempts = [];
    const dirAnchors = [process.env.DSH_INSTALL_DIR].filter((anchor) => Boolean(anchor));
    const fileAnchors = [process.argv[1]].filter((anchor) => Boolean(anchor));
    // Packaged Desktop layout fallback: <install root>/resources/app.asar/dsh.
    const execDir = path.dirname(process.execPath);
    dirAnchors.push(path.join(execDir, 'resources', 'app.asar', 'dsh'));
    const tryAnchor = (filename) => {
        const mod = createRequire(filename)('@deepseek-ai/dsh-tools');
        if (typeof mod?.defineTool !== 'function')
            throw new Error('module resolved without defineTool');
        return mod;
    };
    for (const dir of dirAnchors) {
        try {
            const mod = tryAnchor(path.join(dir, 'probe.js'));
            return (cachedDshTools = mod);
        }
        catch (error) {
            attempts.push(`${dir}: ${String(error)}`);
        }
    }
    for (const file of fileAnchors) {
        try {
            const mod = tryAnchor(file);
            return (cachedDshTools = mod);
        }
        catch (error) {
            attempts.push(`${file}: ${String(error)}`);
        }
    }
    try {
        const mod = tryAnchor(path.join(path.dirname(fileURLToPath(import.meta.url)), 'probe.js'));
        return (cachedDshTools = mod);
    }
    catch (error) {
        attempts.push(`own package: ${String(error)}`);
    }
    throw new Error(`dsh-esp32-s3: cannot resolve @deepseek-ai/dsh-tools from the dsh installation (${attempts.join('; ')})`);
}
/** Names of a tool listing result, tolerating arrays, maps and plain records. */
function extractNames(value, depth = 0) {
    if (value == null || depth > 3)
        return [];
    if (typeof value === 'string')
        return [value];
    if (Array.isArray(value))
        return value.flatMap(item => extractNames(item, depth + 1));
    if (value instanceof Map) {
        const names = [];
        for (const [key, item] of value) {
            if (typeof key === 'string')
                names.push(key);
            names.push(...extractNames(item, depth + 1));
        }
        return names;
    }
    if (typeof value === 'object') {
        const record = value;
        const names = [];
        if (typeof record.name === 'string')
            names.push(record.name);
        for (const item of Object.values(record))
            names.push(...extractNames(item, depth + 1));
        return names;
    }
    return [];
}
/**
 * List tool names visible to the live tools registry.
 * @param ctx - registrant context carrying `ctx.tools`.
 * @returns the discovered names plus a probe note (never throws).
 */
function probeRuntimeToolNames(ctx) {
    const tools = ctx.tools;
    if (!tools)
        return { names: [], detail: 'ctx.tools is unavailable in this context' };
    const attempts = [];
    for (const accessor of ['definitions', 'schemas']) {
        const fn = tools[accessor];
        if (typeof fn !== 'function')
            continue;
        try {
            const names = extractNames(fn.call(tools, undefined));
            if (names.length > 0)
                return { names: [...new Set(names)], detail: `${accessor}() listed ${names.length} names` };
            attempts.push(`${accessor}(): empty`);
        }
        catch (error) {
            attempts.push(`${accessor}(): ${String(error)}`);
        }
    }
    return { names: [], detail: attempts.join('; ') || 'no enumeration accessor on ctx.tools' };
}
/**
 * List plugin row names known to the Cordis registry (best-effort).
 * @param ctx - registrant context carrying `ctx.registry`.
 * @returns the discovered row names plus a probe note (never throws).
 */
function probeCordisRows(ctx) {
    try {
        const registry = ctx.registry;
        let source;
        if (registry != null && typeof registry[Symbol.iterator] === 'function') {
            source = registry;
        }
        else if (registry != null && typeof registry.entries === 'function') {
            source = registry.entries();
        }
        const names = [];
        if (source) {
            for (const entry of source) {
                const key = Array.isArray(entry) ? entry[0] : entry;
                const holder = key;
                const name = holder?.fiber?.name ?? holder?.runtime?.name ?? holder?.name;
                if (typeof name === 'string')
                    names.push(name);
                if (names.length >= 200)
                    break;
            }
        }
        return {
            names: [...new Set(names)],
            detail: names.length > 0 ? `registry listed ${names.length} rows` : 'registry yielded no row names',
        };
    }
    catch (error) {
        return { names: [], detail: `registry scan failed: ${String(error)}` };
    }
}
/**
 * Build the adapter bound to one live Cordis context.
 * @param ctx - plugin context provided by the loader.
 * @returns the narrow registration and probe surface.
 */
export function createDshAdapter(ctx) {
    return {
        registerTool(spec) {
            return ctx.tools.register(loadDshTools().defineTool({
                name: spec.name,
                description: spec.description,
                parameters: spec.parameters,
                output: {
                    schema: spec.output.schema,
                    render: spec.output.render,
                },
                execute: spec.execute,
            }));
        },
        registerCommand(spec) {
            return ctx.commands.register(spec);
        },
        registerSkill(spec) {
            return ctx.skills.register(spec);
        },
        probeBase() {
            const evidence = [];
            const tools = probeRuntimeToolNames(ctx);
            const kicadTools = tools.names.filter(name => /kicad/i.test(name));
            evidence.push({
                source: 'runtime-tools',
                positive: kicadTools.length > 0 ? true : tools.names.length > 0 ? false : null,
                detail: kicadTools.length > 0
                    ? `tools matching /kicad/i: ${kicadTools.join(', ')}`
                    : `no registered tool name matches /kicad/i (${tools.detail})`,
            });
            const rows = probeCordisRows(ctx);
            const kicadRows = rows.names.filter(name => /kicad/i.test(name));
            evidence.push({
                source: 'cordis-registry',
                positive: kicadRows.length > 0 ? true : rows.names.length > 0 ? false : null,
                detail: kicadRows.length > 0
                    ? `plugin rows matching /kicad/i: ${kicadRows.join(', ')}`
                    : `no plugin row matches /kicad/i (${rows.detail})`,
            });
            evidence.push(...collectStandaloneBaseEvidence());
            return evidence;
        },
        hostRows() {
            return ['dsh-esp32-s3'];
        },
    };
}
