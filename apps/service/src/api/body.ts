/** Reading a local API request body with the 64 KiB cap, shared by the routes and the MCP server. */

export const MAX_LOCAL_API_BODY_BYTES = 64 * 1024;

export class BodyTooLargeError extends Error {
  constructor() {
    super(`request body exceeds ${MAX_LOCAL_API_BODY_BYTES} bytes`);
    this.name = "BodyTooLargeError";
  }
}

/** The body as UTF-8 text, or "" when there is none. Throws BodyTooLargeError past the cap. */
export async function readBodyText(req: Request): Promise<string> {
  const lengthHeader = req.headers.get("content-length");
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > MAX_LOCAL_API_BODY_BYTES) {
      await req.body?.cancel().catch(() => {});
      throw new BodyTooLargeError();
    }
  }
  if (req.body === null) {
    return "";
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > MAX_LOCAL_API_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        throw new BodyTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}
