/**
 * Shared toolchain path resolution: the plugin-private virtual environment
 * (`<plugin_root>/python/.venv`) always wins over the global PATH, so setup
 * (`/esp32s3-setup`) can install esptool + PlatformIO in isolation without
 * touching the user's global Python.
 *
 * Pure Node + filesystem checks only — importable from the standalone doctor,
 * the sidecar runner and the setup module alike.
 * @module dsh-esp32-s3/plugins/env-paths
 */

import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Absolute plugin root (the package directory holding `lib/` and `python/`). */
export function pluginRoot(): string {
  return fileURLToPath(new URL('../..', import.meta.url))
}

/** Absolute bundled sidecar package directory. */
export function pythonDir(): string {
  return path.join(pluginRoot(), 'python')
}

/** Private toolchain venv created by `/esp32s3-setup`. */
export function venvDir(): string {
  return path.join(pythonDir(), '.venv')
}

/** Platform-specific directory holding venv executables. */
export function venvBinDir(): string {
  return path.join(venvDir(), process.platform === 'win32' ? 'Scripts' : 'bin')
}

/**
 * Candidate absolute path of one executable inside the private venv.
 * @param name - executable name (`python`, `esptool`, `pio`, ...).
 * @returns the absolute candidate path (may not exist yet).
 */
export function venvExecutable(name: string): string {
  const win = process.platform === 'win32'
  const fileName = win && !path.extname(name) ? `${name}.exe` : name
  return path.join(venvBinDir(), fileName)
}

export interface ResolveOptions {
  /** Override the venv bin dir (tests inject a temp dir). */
  venvBin?: string
  /** Override the environment used for PATH lookups (tests). */
  env?: NodeJS.ProcessEnv
  /** Override the platform rules (tests). */
  platform?: NodeJS.Platform
}

export interface ResolvedTool {
  /** Absolute path of the executable. */
  command: string
  /** Where it came from: the plugin-private venv, or the global PATH. */
  origin: 'bundled' | 'global'
}

/**
 * Locate one executable on PATH (PATHEXT-aware on Windows).
 * @param name - executable name.
 * @param options - injection points for tests.
 * @returns the absolute path, or undefined when absent.
 */
export function findOnPath(name: string, options: ResolveOptions = {}): string | undefined {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const pathVar = env.PATH ?? env.Path ?? ''
  const dirs = pathVar.split(path.delimiter).filter(Boolean)
  // User-local bin (e.g. the uv installer's ~/.local/bin) is not always on
  // PATH; treat it as the last candidate so doctor and setup agree.
  const home = env.USERPROFILE ?? env.HOME
  if (home) {
    const localBin = path.join(home, '.local', 'bin')
    if (!dirs.some(dir => path.resolve(dir).toLowerCase() === localBin.toLowerCase())) {
      dirs.push(localBin)
    }
  }
  const exts = platform === 'win32'
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean).map(ext => ext.toLowerCase())
    : ['']
  for (const dir of dirs) {
    if (platform === 'win32' && !path.extname(name)) {
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext)
        if (existsSync(candidate)) return candidate
      }
    }
    const direct = path.join(dir, name)
    if (existsSync(direct)) return direct
  }
  return undefined
}

/**
 * Resolve one toolchain executable, preferring the plugin-private venv.
 * @param name - executable name (`python`, `esptool`, `pio`, ...).
 * @param options - injection points for tests.
 * @returns the resolved command with its origin, or undefined.
 */
export function resolveTool(name: string, options: ResolveOptions = {}): ResolvedTool | undefined {
  const platform = options.platform ?? process.platform
  const venvBin = options.venvBin ?? venvBinDir()
  const fileName = platform === 'win32' && !path.extname(name) ? `${name}.exe` : name
  const bundled = path.join(venvBin, fileName)
  if (existsSync(bundled)) return { command: bundled, origin: 'bundled' }
  const onPath = findOnPath(name, options)
  if (onPath) return { command: onPath, origin: 'global' }
  return undefined
}

/**
 * Classify an already-found command as bundled or global (for report labels).
 * @param command - command or path returned by a probe.
 * @param options - injection points for tests.
 * @returns `bundled` when the command lives inside the private venv bin dir.
 */
export function originOf(command: string, options: ResolveOptions = {}): 'bundled' | 'global' {
  const venvBin = path.resolve(options.venvBin ?? venvBinDir())
  return path.resolve(command).toLowerCase().startsWith(venvBin.toLowerCase()) ? 'bundled' : 'global'
}
