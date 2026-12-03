/**
 * `esp32s3_query_whitelist` — read-only query over the offline parts whitelist.
 *
 * The whitelist (`assets/whitelist.json`) is a curated, offline index of JLC
 * basic/verified components for ESP32-S3 boards. The tool never mutates the
 * asset and never contacts the network: lookup is local JSON only.
 * @module dsh-esp32-s3/plugins/assets
 */

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { DshAdapter } from '../dsh.js'

// ---------------------------------------------------------------------------
// Data types
// ---------------------------------------------------------------------------

export interface WhitelistComponent {
  id: string
  category: string
  mpn: string
  lcsc: string | null
  lcsc_confidence: 'medium' | 'low' | 'unverified'
  kicad_symbol: string
  kicad_footprint: string
  key_specs: Record<string, string>
  role?: string
}

export interface WhitelistFile {
  schema: string
  updated: string
  notice: string
  components: WhitelistComponent[]
}

export interface QueryFilters {
  category?: string
  keyword?: string
  limit?: number
}

export interface QueryResult {
  total: number
  returned: number
  filters: QueryFilters
  categories: Record<string, number>
  items: WhitelistComponent[]
  notes: string[]
}

// ---------------------------------------------------------------------------
// Pure lookup (standalone-testable; no DSH imports)
// ---------------------------------------------------------------------------

let cachedWhitelist: WhitelistFile | undefined

/**
 * Load and cache the offline whitelist asset.
 * @returns the parsed whitelist file.
 * @throws when the asset is missing or malformed.
 */
export function loadWhitelist(): WhitelistFile {
  if (cachedWhitelist) return cachedWhitelist
  const assetPath = fileURLToPath(new URL('../../assets/whitelist.json', import.meta.url))
  const parsed = JSON.parse(readFileSync(assetPath, 'utf8')) as WhitelistFile
  if (!Array.isArray(parsed.components)) {
    throw new Error('whitelist asset malformed: components must be an array')
  }
  cachedWhitelist = parsed
  return parsed
}

/**
 * Search the whitelist by category and/or keyword (both case-insensitive).
 * Keyword matches id, mpn, role, category and key-spec text.
 * @param data - the loaded whitelist.
 * @param filters - category exact match, keyword substring, and result limit.
 * @returns a bounded, structured query result.
 */
export function queryWhitelist(data: WhitelistFile, filters: QueryFilters): QueryResult {
  const limit = Math.min(Math.max(filters.limit ?? 20, 1), 50)
  const category = filters.category?.trim().toLowerCase() || undefined
  const keyword = filters.keyword?.trim().toLowerCase() || undefined

  const categories: Record<string, number> = {}
  for (const component of data.components) {
    categories[component.category] = (categories[component.category] ?? 0) + 1
  }

  const haystack = (component: WhitelistComponent): string => [
    component.id,
    component.category,
    component.mpn,
    component.role ?? '',
    component.kicad_symbol,
    component.kicad_footprint,
    Object.entries(component.key_specs).map(([key, value]) => `${key} ${value}`).join(' '),
  ].join(' ').toLowerCase()

  const matched = data.components.filter(component => {
    if (category && component.category.toLowerCase() !== category) return false
    if (keyword && !haystack(component).includes(keyword)) return false
    return true
  })
  const items = matched.slice(0, limit)

  return {
    total: matched.length,
    returned: items.length,
    filters: { ...(category ? { category: filters.category } : {}), ...(keyword ? { keyword: filters.keyword } : {}), limit },
    categories,
    items,
    notes: [
      'Read-only offline lookup; the whitelist is never modified.',
      'lcsc 编号按 lcsc_confidence 下单前在嘉立创用 MPN 核对（medium 必核）。',
      matched.length > items.length ? `matched ${matched.length}, showing first ${items.length}; raise limit to see more (max 50)` : 'all matches shown',
    ],
  }
}

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

/**
 * Register the `esp32s3_query_whitelist` tool on the tools registry.
 * @param ctx - plugin context supplied by the loader.
 * @param adapter - narrow DSH adapter that performs the registration.
 */
export function registerAssets(ctx: Context, adapter: DshAdapter): void {
  ctx.effect(() => adapter.registerTool({
    name: 'esp32s3_query_whitelist',
    description:
      'Query the offline curated parts whitelist for ESP32-S3 boards (JLC basic/verified components: '
      + 'modules, USB-C, LDO/Buck, ESD, 0603 R/C, switches, LEDs, WS2812B, I2C sensors). Filter by '
      + 'category and/or keyword over MPN, role and key specs; returns id, MPN, LCSC number with '
      + 'confidence, KiCad symbol/footprint and key specs. Read-only local lookup.',
    parameters: {
      category: {
        type: 'string',
        description: 'Exact category filter: module | connector | power | protection | inductor | resistor | capacitor | switch | led | rgb-led | sensor | semiconductor.',
      },
      keyword: {
        type: 'string',
        description: 'Case-insensitive substring matched against id, MPN, role, category and key specs (e.g. "5.1k", "WS2812", "ESD").',
      },
      limit: {
        type: 'integer',
        description: 'Maximum items returned, 1-50; default 20.',
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    execute: async (args) => queryWhitelist(loadWhitelist(), {
      category: typeof args.category === 'string' ? args.category : undefined,
      keyword: typeof args.keyword === 'string' ? args.keyword : undefined,
      limit: typeof args.limit === 'number' ? args.limit : undefined,
    }),
  }))
}
