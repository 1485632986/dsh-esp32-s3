/**
 * dsh-esp32-s3 — lightweight ESP32-S3 development-board assistant.
 *
 * Phase 1 surfaces: the `esp32s3_check_env` tool, the `/esp32s3-doctor` slash
 * command, and one embedded skill. No frontend UI, no KiCad reimplementation:
 * KiCad work belongs to the `LuYanFCP/dsh-kicad` base plugin.
 * @module dsh-esp32-s3
 */

import type { Context } from '@deepseek-ai/cordis'
import { createDshAdapter } from './dsh.js'
import { registerEnvDoctor } from './plugins/env-doctor.js'
import { registerEnvSetup } from './plugins/env-setup.js'
import { registerAssets } from './plugins/assets.js'
import { registerInitWorkspace } from './plugins/init-workspace.js'
import { registerS3Sidecar } from './plugins/s3-sidecar.js'
import { registerSkillLoader } from './plugins/skill-loader.js'

/** Plugin row display name (must match the bundle manifest). */
export const name = 'dsh-esp32-s3'

/** Services this plugin registers into: tools, slash commands, skills. */
export const inject = ['tools', 'commands', 'skills']

/**
 * Activate the plugin: wire the narrow DSH adapter and register the doctor,
 * whitelist, workspace-scaffold and s3_checker sidecar surfaces, each inside
 * its own `ctx.effect`.
 * @param ctx - plugin context supplied by the loader.
 */
export function apply(ctx: Context): void {
  const adapter = createDshAdapter(ctx)
  registerEnvDoctor(ctx, adapter)
  registerEnvSetup(ctx, adapter)
  registerAssets(ctx, adapter)
  registerInitWorkspace(ctx, adapter)
  registerS3Sidecar(ctx, adapter)
  registerSkillLoader(ctx, adapter)
}
