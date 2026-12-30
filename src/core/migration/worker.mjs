// SQLite validation and packaging run off the HTTP event loop. No password in
// argv, inherited environment, console or crash diagnostics.
import { exportBundle, importBundle } from './bundle.mjs'
process.once('disconnect', () => process.exit(1))
process.once('message', async ({ job, input }) => {
  let result
  try {
    result = { value: await (job === 'export' ? exportBundle : importBundle)(input) }
  } catch (err) {
    result = { missing:err?.missing, assetMessage:err?.assetMessage, reason: err?.migrationReason || (err?.code === 'ENOSPC' ? 'space' : 'invalid') }
  }
  process.send(result, () => process.exit(0))
})
