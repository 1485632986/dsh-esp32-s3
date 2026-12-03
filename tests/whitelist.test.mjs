/**
 * D3 regression: whitelist kicad_symbol names must exist in the KiCad 10
 * official libraries (verified against kicad_library_symbol 10.0.8).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const whitelistPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'whitelist.json')
const whitelist = JSON.parse(readFileSync(whitelistPath, 'utf8'))

function allSymbols() {
  return whitelist.components.map(item => ({ id: item.id, symbol: item.kicad_symbol }))
}

test('D3 白名单：KiCad 8 废弃符号名不得出现', () => {
  const stale = [
    'Connector_Generic:Conn_01x04_Pin', // KiCad 10: Connector_Generic:Conn_01x04
    'Connector_Generic:Conn_01x02_Pin', // KiCad 10: Connector_Generic:Conn_01x02
    'Sensor:SHT4x', // KiCad 10: Sensor_Humidity:SHT4x
    'Regulator_Switching:SY8089', // absent from KiCad 10 libs -> custom
  ]
  for (const { id, symbol } of allSymbols()) {
    assert.ok(!stale.includes(symbol), `${id}: stale KiCad 8 symbol name ${symbol}`)
  }
  // Bare "Connector:Conn_01x04" (no _Pin/_Socket suffix) does not exist either.
  for (const { id, symbol } of allSymbols()) {
    assert.ok(!/^Connector:Conn_01x\d+$/.test(symbol), `${id}: bare ${symbol} does not exist in KiCad 10`)
  }
})

test('D3 白名单：修正后的符号名在位', () => {
  const symbols = allSymbols().map(entry => entry.symbol)
  assert.ok(symbols.includes('Connector_Generic:Conn_01x04'), 'header/JST entries must use Connector_Generic:Conn_01x04')
  assert.ok(symbols.includes('Connector_Generic:Conn_01x02'), 'header-1x2 must use Connector_Generic:Conn_01x02')
  assert.ok(symbols.includes('Sensor_Humidity:SHT4x'), 'SHT4x must use Sensor_Humidity library')
  // SY8089 has no KiCad 10 symbol: it must be marked custom, never a dead lib_id.
  const sy = whitelist.components.find(item => item.id === 'sy8089-3-3')
  assert.equal(sy.kicad_symbol, 'custom')
})
