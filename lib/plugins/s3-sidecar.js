/**
 * `esp32s3_verify_board` / `esp32s3_gen_bringup_firmware` — DSH tools backed by
 * the `python/s3_checker` sidecar CLI.
 *
 * The Python package owns the ESP32-S3-specific fatal rules (PIN-01/PIN-02/
 * USB-01/USB-02/RF-01) and bringup firmware generation; generic ERC/DRC stays
 * with the dsh-kicad base. This module only spawns the local CLI and returns
 * its JSON — fully offline, no cloud accounts, read-mostly (firmware mode
 * writes only inside `<project>/firmware/`).
 * @module dsh-esp32-s3/plugins/s3-sidecar
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pluginRoot, venvExecutable } from './env-paths.js';
const SPAWN_TIMEOUT_MS = 120_000;
/** Absolute path of the bundled `python/` sidecar package directory. */
function sidecarDir() {
    return fileURLToPath(new URL('../../python', import.meta.url));
}
/**
 * Quote one command-line argument when it needs it (spaces, quotes, shell
 * metacharacters). Windows project paths regularly contain spaces, so every
 * runner command is assembled from quoted parts instead of bare joining.
 * @param arg - one argument.
 * @returns the argument, quoted when required.
 */
function quoteArg(arg) {
    if (/[\s"^&|<>()%!]/.test(arg)) {
        return `"${arg.replace(/"/g, '\\"')}"`;
    }
    return arg;
}
/**
 * Run the s3_checker CLI with one mode and parse its JSON output.
 *
 * Tries plain interpreters first (the package is stdlib-only), then `uv run`
 * for uv-managed environments. Never mutates anything outside the project dir.
 * @param mode - `check` or `firmware`.
 * @param projectDir - absolute project directory.
 * @returns parsed JSON payload plus the runner that produced it.
 * @throws when no runner succeeds or the CLI reports a structured error.
 */
function runSidecar(mode, projectDir) {
    const pythonDir = sidecarDir();
    const tmpRoot = path.join(pluginRoot(), '.tmp');
    const pioCoreDir = path.join(pluginRoot(), '.platformio');
    mkdirSync(tmpRoot, { recursive: true });
    const args = ['-m', 's3_checker.cli', '--mode', mode, '--project', projectDir, '--format', 'json'];
    const pythonArgs = args.map(quoteArg).join(' ');
    // The plugin-private .venv interpreter (created by /esp32s3-setup) always
    // wins over the global interpreters; the runner label records the origin.
    const bundledPython = venvExecutable('python');
    const attempts = [
        ...(existsSync(bundledPython) ? [{ label: 'bundled-venv', command: `${quoteArg(bundledPython)} ${pythonArgs}` }] : []),
        { label: 'python', command: `python ${pythonArgs}` },
        { label: 'python3', command: `python3 ${pythonArgs}` },
        {
            label: 'uv',
            command: ['uv', 'run', '--project', pythonDir, 's3-checker', '--mode', mode, '--project', projectDir, '--format', 'json']
                .map(quoteArg).join(' '),
        },
    ];
    const failures = [];
    for (const attempt of attempts) {
        const result = spawnSync(attempt.command, {
            encoding: 'utf8',
            timeout: SPAWN_TIMEOUT_MS,
            shell: true,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            cwd: pythonDir,
            env: {
                ...process.env,
                PYTHONPATH: pythonDir + (process.env.PYTHONPATH ? path.delimiter + process.env.PYTHONPATH : ''),
                // Pin the child's stdio encoding: on zh-CN Windows the default ANSI
                // codepage (cp936) garbles Chinese JSON decoded as UTF-8 upstream.
                PYTHONIOENCODING: 'utf-8',
                PYTHONUTF8: '1',
                // Same confinement as env-setup: plugin-local temp and PlatformIO core
                // dir (user-profile folder protection blocks ~/.platformio / %TEMP%).
                TMPDIR: tmpRoot,
                TEMP: tmpRoot,
                TMP: tmpRoot,
                PLATFORMIO_CORE_DIR: pioCoreDir,
                PLATFORMIO_SETTING_ENABLE_TELEMETRY: 'No',
            },
        });
        const stdout = (result.stdout ?? '').trim();
        if (result.error !== undefined) {
            failures.push(`${attempt.label}: ${String(result.error)}`);
            continue;
        }
        // The CLI prints exactly one JSON document on stdout; tolerate a wrapper.
        const lines = stdout.split(/\r?\n/).filter(line => line.trim().length > 0);
        let payload;
        for (const candidate of [stdout, lines[lines.length - 1] ?? '']) {
            try {
                payload = JSON.parse(candidate);
                break;
            }
            catch {
                // try the next candidate
            }
        }
        if (payload === undefined) {
            failures.push(`${attempt.label}: exit ${result.status}, non-JSON output: ${(result.stderr || stdout).slice(0, 200)}`);
            continue;
        }
        return { ok: true, payload, runner: attempt.label };
    }
    throw new Error(`s3_checker sidecar failed for mode=${mode}: ${failures.join('; ')}`);
}
/**
 * Register both ESP32-S3 sidecar tools on the tools registry.
 * @param ctx - plugin context supplied by the loader.
 * @param adapter - narrow DSH adapter that performs the registrations.
 */
export function registerS3Sidecar(ctx, adapter) {
    ctx.effect(() => {
        const disposables = [
            adapter.registerTool({
                name: 'esp32s3_verify_board',
                description: 'Verify an ESP32-S3 board project against the five ESP32-S3-specific fatal rules that generic '
                    + 'ERC/DRC does not cover: PIN-01 (octal-PSRAM variants must leave GPIO35/36/37 unconnected), '
                    + 'PIN-02 (GPIO45/46 must not be pulled up to 3V3; GPIO0 needs a download-mode pulldown path or '
                    + 'test point), USB-01 (GPIO19/20 must map to USB-C DN1/DN2 and DP1/DP2, no swap, both sides '
                    + 'connected), USB-02 (CC1 and CC2 each need their own 5.1kΩ resistor to GND, never shared), and '
                    + 'RF-01 (no copper under the module antenna projection when a .kicad_pcb is present). Reads '
                    + 'esp32s3-board.json for the module variant, reuses an exported netlist or calls local kicad-cli. '
                    + 'Returns {passed, summary:{fatal,warning}, issues:[{rule_id,severity,component,net,message,fix_hint}]}.',
                parameters: {
                    projectDir: {
                        type: 'string',
                        required: true,
                        description: 'Absolute path of the project directory (contains esp32s3-board.json and a netlist export or *.kicad_sch).',
                    },
                },
                output: {
                    schema: { type: 'object', additionalProperties: true },
                    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
                },
                execute: async (args) => {
                    const outcome = runSidecar('check', String(args.projectDir));
                    return { ...outcome.payload, _runner: outcome.runner };
                },
            }),
            adapter.registerTool({
                name: 'esp32s3_gen_bringup_firmware',
                description: 'Generate the on-power bringup firmware for an ESP32-S3 board project from its schematic netlist: '
                    + 'extracts LED / button / I2C / SPI / UART peripheral mappings from ESP32-S3 GPIO connections and '
                    + 'writes <project>/firmware/ with include/board_pins.h and a minimal PlatformIO project (heartbeat '
                    + 'LED, USB CDC serial echo, I2C bus address scan). Writes only inside <project>/firmware/ and '
                    + 'never overwrites schematic or PCB sources.',
                parameters: {
                    projectDir: {
                        type: 'string',
                        required: true,
                        description: 'Absolute path of the project directory to read the netlist from and write firmware/ into.',
                    },
                },
                output: {
                    schema: { type: 'object', additionalProperties: true },
                    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
                },
                execute: async (args) => {
                    const outcome = runSidecar('firmware', String(args.projectDir));
                    return { ...outcome.payload, _runner: outcome.runner };
                },
            }),
        ];
        return () => {
            for (const dispose of disposables.reverse())
                dispose();
        };
    });
}
/** Exported for diagnostics: whether the bundled sidecar package exists. */
export function sidecarAvailable() {
    return existsSync(path.join(sidecarDir(), 's3_checker', 'cli.py'));
}
