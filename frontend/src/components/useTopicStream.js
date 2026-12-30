import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { fetchSession, openSessionStream, rpc } from '../lib/api.js'
import { createLiveCursor, emptyLiveStream } from '../lib/chat-stream.js'
import { applyToolDetailEvent } from '../lib/context-ring.js'

// Each probe gets its own deadline, including the fallback after a failed session GET.
async function withDeadline(request) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 800)
  try {
    return await request(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

export default function useTopicStream(topic, submittedAt, onStateUpdated, onHandoff) {
  const topicId = topic?.id
  const stream = useRef(null)
  const [sent, setSent] = useState(null)
  // A send knows the session before get-state. Adopt it until the topic
  // catches up, without reconnecting when both report the same session.
  const awaitingTopic = sent && sent.topicId === topicId && sent.previous === topic?.sessionId
  const sessionId = awaitingTopic ? sent.sessionId : topic?.sessionId
  useLayoutEffect(() => {
    if (sent && !awaitingTopic) setSent(null)
  }, [sent, awaitingTopic])
  function connectSent(id) {
    if (!id) return
    if (stream.current?.id === id) stream.current.ensureConnected?.()
    else setSent({ topicId, previous: topic?.sessionId, sessionId: id })
  }

  const [live, setLive] = useState(emptyLiveStream)
  const [liveSynced, setLiveSynced] = useState(false)
  // The final tool result and run.completed can share a React batch. Capture
  // details with the outgoing cursor before clearing it for the next run.
  const details = useRef({})
  const handoff = useCallback((previous, at) => {
    onHandoff({ ...previous, toolDetails: details.current, endedAt: Date.now() }, at)
  }, [onHandoff])
  const [runTimings, setRunTimings] = useState({})
  const [syncPending, setSyncPending] = useState(false)
  const pendingEnd = useRef(null)
  function awaitReply(runId) {
    pendingEnd.current = { runId, endedAt: performance.now() }
    setSyncPending(true)
  }
  const retryMs = useRef(0)
  const lastFrame = useRef(0)
  const refreshState = useCallback(async () => {
    const next = await withDeadline(signal => rpc('get-state', {}, { signal }))
    onStateUpdated?.(next)
  }, [onStateUpdated])

  const cursor = useMemo(() => createLiveCursor((next, previous, at, source) => {
    if (previous.runId && previous.runId !== next.runId) {
      if (source === 'session' || source === 'terminal') awaitReply(previous.runId)
      handoff(previous, source === 'topic' ? at : performance.now())
    }
    if (next.runId !== previous.runId) details.current = {}
    setLive(next)
  }), [topicId, sessionId, handoff])

  const previousTopic = useRef(topicId)
  useLayoutEffect(() => {
    // A model change can replace the session before its last terminal arrives.
    if (previousTopic.current === topicId && live.runId) {
      handoff(live, awaitingTopic ? performance.now() : submittedAt)
    }
    previousTopic.current = topicId
    lastFrame.current = 0
    retryMs.current = 0
    setLive(emptyLiveStream())
    setLiveSynced(false)
    pendingEnd.current = null
    setSyncPending(false)
    details.current = {}
  }, [cursor])

  // A new snapshot can be idle again even if the whole turn was missed by get-state.
  // A local card telemetry patch keeps the same topic object and must not clear live.
  useLayoutEffect(() => {
    if (!sessionId || topic?.sessionId !== sessionId || topic.messagesWindow === 'none') return
    // An old idle response may arrive after the first terminal refresh failed.
    // It cannot acknowledge a turn that wasn't over when the request left.
    const pending = pendingEnd.current
    if (pending && !(submittedAt > pending.endedAt)
      && !topic.messages?.some(m => m.role === 'assistant' && m.runId === pending.runId)) return
    const accepted = cursor.snapshot({
      running: topic.running, runId: topic.activeRunId, messages: topic.messages,
    }, { submittedAt }, 'topic')
    if (accepted && topic.messagesWindow === 'full') {
      retryMs.current = 0
      pendingEnd.current = null
      setSyncPending(false)
    }
  }, [cursor, topic, sessionId, submittedAt])

  useLayoutEffect(() => {
    if (!sessionId) return
    const close = openSessionStream(sessionId, (evt, request) => {
      if (evt.event === 'stream.error') {
        setLiveSynced(false)
        setSyncPending(true)
        return
      }
      const { timing, endedRunId, ignored } = cursor.frame(evt, request)
      if (ignored) return
      lastFrame.current = performance.now()
      if (evt.event === 'resumed' || evt.event === 'run.started') setLiveSynced(true)
      if (evt.call_id) details.current = applyToolDetailEvent(details.current, evt)
      if (endedRunId) {
        awaitReply(endedRunId)
        refreshState().catch(() => {})
      }
      if (timing) {
        setRunTimings(prev => ({ ...prev, [timing.runId]: { startedAt: timing.startedAt, endedAt: timing.endedAt } }))
      }
    }, { getRunId: cursor.getRunId })
    stream.current = { id: sessionId, ensureConnected: close.ensureConnected }
    return () => {
      stream.current = null
      close()
    }
  }, [sessionId, cursor, refreshState])

  // A stopped engine can still be diagnosing a failure or handing off the queue.
  const topicRunId = topic?.running ? topic.activeRunId : ''
  const needsPoll = Boolean(awaitingTopic || syncPending || live.running || topic?.running || topic?.pendingSettle
    || topic?.diagnosing || (topic?.queueCount && !topic.queuePaused))
  useEffect(() => {
    if (!sessionId || !needsPoll) return
    let closed = false
    let timer
    const poll = async () => {
      try {
        if (performance.now() - lastFrame.current < 300) return
        const request = { submittedAt: performance.now() }
        const session = await withDeadline(signal => fetchSession(sessionId, signal)).catch(() => null)
        if (closed) return
        const snap = session?.live
        const needsRefresh = !snap?.running || snap.runId !== topicRunId || session.pendingSettle
          || session.diagnosing || session.queue_length || retryMs.current > 0
        // An idle session removes the last live indicator. Keep polling until
        // the matching global snapshot above acknowledges the refresh.
        if (needsRefresh) setSyncPending(true)
        if (snap) {
          if (!cursor.snapshot(snap, request, 'session')) return
          setLiveSynced(true)
        }
        if (!needsRefresh) return
        retryMs.current = Math.min(5000, retryMs.current * 2 || 250)
        await refreshState().catch(() => {})
      } finally {
        if (!closed) timer = setTimeout(poll, retryMs.current || 450)
      }
    }
    timer = setTimeout(poll, 450)
    return () => {
      clearTimeout(timer)
      closed = true
    }
  }, [sessionId, topicRunId, needsPoll, cursor, refreshState])

  const liveRunning = live.running || Boolean(topic?.running && (!sessionId || !topicRunId))
  return { live, liveRunning, liveSynced, runTimings, toolDetails: details.current, refreshState, cursor, connectSent }
}
