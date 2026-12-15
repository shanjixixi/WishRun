#!/usr/bin/env node
// Extract the enumerations the ACP mapper is checked against from an ACP schema.json, into a small fixture the
// offline test suite reads (test/fixtures/acp-schema-<tag>.json).
//
//   curl -sSL -o /tmp/acp-schema.json \
//     https://raw.githubusercontent.com/agentclientprotocol/agent-client-protocol/schema-v1.36.1/schema/v1/schema.json
//   node scripts/acp-schema-kinds.mjs /tmp/acp-schema.json schema-v1.36.1 > test/fixtures/acp-schema-v1.36.1.json
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const [file, tag] = process.argv.slice(2)
if (!file || !tag) { console.error('usage: acp-schema-kinds.mjs <schema.json> <tag>'); process.exit(2) }
const raw = readFileSync(file)
const defs = JSON.parse(raw).$defs
const consts = name => (defs[name].oneOf || defs[name].anyOf).map(v => v.const ?? v.properties?.[Object.keys(v.properties || {})[0]]?.const)
const out = {
  source: `https://raw.githubusercontent.com/agentclientprotocol/agent-client-protocol/${tag}/schema/v1/schema.json`,
  sha256: createHash('sha256').update(raw).digest('hex'),
  sessionUpdate: defs.SessionUpdate.oneOf.map(v => v.properties.sessionUpdate.const),
  toolCallStatus: consts('ToolCallStatus'),
  stopReason: consts('StopReason'),
  permissionOptionKind: consts('PermissionOptionKind'),
}
process.stdout.write(JSON.stringify(out, null, 2) + '\n')
