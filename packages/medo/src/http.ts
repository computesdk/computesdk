/**
 * Shared incremental byte-bounded HTTP response reader.
 *
 * Checks `Content-Length` upfront and aborts/cancels the body stream
 * immediately once `maxBytes` is exceeded.
 */
export async function readBoundedResponseText(
  res: Response,
  maxBytes: number,
  onExceeded: (observedBytes?: number) => Error
): Promise<string> {
  const rawLength = res.headers.get('content-length');
  const contentLength = rawLength !== null ? Number(rawLength) : NaN;
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw onExceeded(contentLength);
  }

  if (!res.body) {
    const text = await res.text();
    const actual = Buffer.byteLength(text, 'utf8');
    if (actual > maxBytes) {
      throw onExceeded(actual);
    }
    return text;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let totalBytes = 0;
  let out = '';

  try {
    let step = await reader.read();
    while (!step.done) {
      const chunk = step.value;
      if (chunk && chunk.byteLength > 0) {
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          throw onExceeded(totalBytes);
        }
        out += decoder.decode(chunk, { stream: true });
      }
      step = await reader.read();
    }
    out += decoder.decode();
    return out;
  } finally {
    reader.releaseLock();
  }
}
