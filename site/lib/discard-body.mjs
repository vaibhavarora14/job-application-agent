/**
 * Read and drop a fetch response body nobody needs. Never throws, never awaited.
 *
 * A fetch whose body is never read can stay open in the browser after `response.ok` is
 * checked. Suspected (not confirmed in a browser) to keep the homepage's network from
 * going idle (#317).
 * @param {{ arrayBuffer?: () => Promise<ArrayBuffer> } | null | undefined} response
 */
export function discardResponseBody(response) {
  try {
    response?.arrayBuffer?.().catch(() => {});
  } catch {
    /* Already consumed or unreadable: nothing left to drain. */
  }
}
