/** SDK 0.2.1 tool result normalization. Strict parsing never treats truncated text as JSON. */
export const textOf = blocks => (blocks ?? []).filter(x => x?.type === 'text').map(x => x.text).join('\n')

export function parseToolMessage(message) {
  const text = textOf(message?.content).replace(/^Error:\s*/, '')
  try {
    return { callId: message.toolCallId ?? message.callId ?? message.source?.callId, value: JSON.parse(text) }
  } catch { return null }
}
