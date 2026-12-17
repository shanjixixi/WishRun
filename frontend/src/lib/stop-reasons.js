// #130: stopUnconfirmed.sessions[].held[].reason (session-runtime UNCONFIRMED_STOP_REASONS) → i18n key.
// Shared by the card drawer and the topic notice so a new reason code is labelled in both.
export const STOP_REASON_KEYS = Object.freeze({
  'kernel-restart': 'card.stopReasonKernelRestart',
  'kernel-crash': 'card.stopReasonKernelCrash',
  'process-exited': 'card.stopReasonProcessExited',
  'prompt-abandoned': 'card.stopReasonPromptAbandoned',
  'reply-unverified': 'card.stopReasonReplyUnverified',
  'cancel-unanswered': 'card.stopReasonCancelUnanswered',
})

export function stopReasonKey(reason) {
  return STOP_REASON_KEYS[reason] || 'card.stopReasonCancelUnanswered'
}
