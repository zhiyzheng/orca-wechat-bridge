import { assert, mountWorker, test } from 'orca/testing'
import * as main from './worker.mjs'

test('an unbound worker exposes the idle sidebar without service calls', async () => {
  const worker = await mountWorker(main)
  try {
    assert.deepEqual(await worker.request('binding.state', {}), { phase: 'idle' })
    assert.equal(worker.host.callsOf('secrets.get').length, 1)
    assert.equal(worker.host.callsOf('secrets.set').length, 0)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }
})
