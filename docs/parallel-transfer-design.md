# Parallel provider transfer design

This is the next protocol slice for true multi-provider payload parallelism. The
current production path remains the single ordered stream with provider racing,
because it already has stronger end-to-end verification and resume behavior.

## Contract

- One parent transfer ID owns the user-visible progress and final file.
- Each provider receives a unique child transfer ID and a contiguous half-open
  chunk range: `[startChunk, endChunk)`.
- The receiver creates all child sinks before sending requests. Each sink writes
  verified plaintext chunks into the parent transfer's IndexedDB chunk namespace.
- Every child sends `file-start-v3` with its child key, range bounds, chunk size,
  and parent transfer ID.
- Every child sends `file-chunk-v3` using the child transfer ID in AES-GCM AAD,
  while the payload metadata carries the parent ID and absolute chunk index.
- Every child sends `file-range-end-v3` with a digest of its ordered range.
- The receiver accepts child ranges independently, rejects duplicate or
  out-of-range indices, and only assembles the parent after every planned range
  is complete.

## Integrity invariants

- A chunk index belongs to exactly one planned range.
- A child may write only within its declared range.
- Each chunk is authenticated by AES-GCM and checked by its SHA-256 digest.
- The parent stores all chunk digests in absolute index order and computes the
  existing transfer digest before finalizing.
- A provider failure leaves completed ranges intact and retries only the failed
  range with a new child transfer ID.
- Cancellation removes the parent manifest and all parent chunks.

## Backpressure and scheduling

- Start at most three child ranges concurrently, matching the direct-route
  ceiling used by the current transfer UI.
- Use the existing per-channel high-water backpressure and sender bandwidth
  limiter for each child.
- Give each range a bounded retry count and select another advertised provider
  when the current provider fails.
- Progress is the sum of verified absolute chunk bytes, not child completion
  percentage, so the UI remains monotonic.

## Migration and compatibility

- Keep `file-start-v2`/`file-chunk-v2` for browsers that do not advertise the
  range protocol.
- Negotiate `protocol: 3` in `file-request`; fall back to the current v2 stream
  when a provider does not support it.
- Do not advertise a direct-to-disk resume as complete until the selected file
  handle has been reopened and seeked successfully.

The implementation must add protocol tests for range coverage, duplicate
rejection, child failure/retry, parent digest ordering, and v2 fallback before
enabling the feature by default.
