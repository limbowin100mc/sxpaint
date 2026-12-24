/**
 * Lets the UI breathe between frames. A MessageChannel hop is not throttled
 * in background windows the way setTimeout is (one per second), so exports
 * driven by an AI from behind another window stay fast.
 */
export function yieldNow(): Promise<void> {
  return new Promise((resolve) => {
    const ch = new MessageChannel()
    ch.port1.onmessage = () => {
      ch.port1.close()
      resolve()
    }
    ch.port2.postMessage(0)
  })
}
