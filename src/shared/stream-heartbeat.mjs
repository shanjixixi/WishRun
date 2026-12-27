// #481 The heartbeat of the event streams (/api/messages, /api/sessions/:id/stream), one definition for the kernel that
// sends it and the page that listens for it.
//
// It is an ordinary `data:` frame without an `event:` name: EventSource hands a page neither comments (`: ping`) nor
// frames with a name of their own through `onmessage`, and a page that cannot see the heartbeat cannot tell a quiet
// connection from a dead one. frontend/src/lib/live-stream.js keeps the frame to itself; no listener ever gets it.
//
// A page that knows the frame says so in the address of the stream (`?hb=data`). One that was opened before the kernel
// was upgraded does not know it, would take it for a change of state and read everything again with every heartbeat: it
// gets the comment it always got.

/** How often a stream that has nothing else to say sends one. */
export const SSE_HEARTBEAT_MS = 25_000

/** No kernel event is called this: those are all `core.*`. */
export const WB_HEARTBEAT_TYPE = '__wb_heartbeat__'

/**
 * `instanceId` is new for every kernel process. `webBuild` names the frontend this kernel serves ('' when it is not
 * known), see readWebBuild in src/server.mjs.
 */
export function heartbeatFrame({ instanceId, webBuild = '' }, at = Date.now()) {
  return `data: ${JSON.stringify({ type: WB_HEARTBEAT_TYPE, at, instanceId, webBuild })}\n\n`
}

const FRAMES = ['hb', 'data']
/** The address of a stream, for a page that knows the heartbeat as a frame. */
export const withHeartbeatFrames = url => `${url}${url.includes('?') ? '&' : '?'}${FRAMES.join('=')}`
export const wantsHeartbeatFrames = searchParams => searchParams.get(FRAMES[0]) === FRAMES[1]
/** The heartbeat for everyone else. It keeps the connection open and is invisible to the page. */
export const HEARTBEAT_COMMENT = ': ping\n\n'

/** The <meta> of web/dist/index.html that names its build. frontend/build.mjs writes it, page and kernel read it. */
export const WEB_BUILD_META = 'infinite-code:web-build'
