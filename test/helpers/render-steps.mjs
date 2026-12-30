// One cursor per scenario. A step never launches a page, retries an action or introduces a
// CDP round trip. Keep the name first: detailLines retains only the start of the reason for the gate.
export function renderSteps() {
  let name = '启动'
  return {
    mark(step) { name = step },
    async failure(error, snapshot) {
      let state
      try {
        state = JSON.stringify(await snapshot())
      } catch (probeError) {
        // A lost execution context must not replace the original error.
        state = '取样失败 ' + probeError.message
      }
      const message = `[${name}] ${error.message ?? error} | ${state}`
      const failure = new Error(message, { cause: error })
      // The runner uses the first test-file frame for its link. Keep the assertion's location.
      if (error.stack) failure.stack = `${failure.name}: ${message}\n${error.stack}`
      return failure
    },
  }
}
