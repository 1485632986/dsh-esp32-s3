/**
 * `esp32s3-hardware-design` skill loader.
 *
 * Registers the hardware-design state machine (skills/esp32s3-hardware-design/
 * SKILL.md) as an embedded runtime skill on activation, with `path` and a
 * directory `resourceBase` so discovery consumers can resolve the instruction
 * file and any relative resources. The body is read from disk at registration:
 * SKILL.md stays the single source of truth for the dsh-esp32-s3 × dsh-kicad
 * collaboration state machine.
 * @module dsh-esp32-s3/plugins/skill-loader
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { DshAdapter } from '../dsh.js'

/** The one hardware skill this plugin publishes. */
export const HARDWARE_SKILL_NAME = 'esp32s3-hardware-design'

/** Directory (resourceBase) holding SKILL.md. */
export function skillResourceDir(): string {
  return fileURLToPath(new URL('../../skills/esp32s3-hardware-design', import.meta.url))
}

/**
 * Register the `esp32s3-hardware-design` skill from its SKILL.md.
 * @param ctx - plugin context supplied by the loader.
 * @param adapter - narrow DSH adapter that performs the registration.
 * @returns the disposer is owned by the surrounding `ctx.effect`.
 */
export function registerSkillLoader(ctx: Context, adapter: DshAdapter): void {
  ctx.effect(() => {
    const resourceDir = skillResourceDir()
    const skillFile = path.join(resourceDir, 'SKILL.md')
    const content = readFileSync(skillFile, 'utf8')
    return adapter.registerSkill({
      name: HARDWARE_SKILL_NAME,
      description:
        'Hard state machine for ESP32-S3 hardware design on the dsh-kicad base: environment gate, '
        + 'whitelist/spec lock, workspace scaffold, schematic dual gate (ERC + design-checks + fatal '
        + 'rules), PCB checks with antenna keepout review, and gated fab/firmware delivery.',
      whenToUse:
        'Whenever designing, reviewing or modifying an ESP32-S3 development board with the dsh-kicad '
        + 'base, or when the user starts a board project in this workspace.',
      content,
      source: 'bundled',
      path: skillFile,
      resourceBase: { kind: 'directory', path: resourceDir },
      invocation: { modelInvocable: true, userInvocable: true },
    })
  })
}
