/** The answer is larger than the caller accepts. Reading stopped there and the connection was released. */
export class ResponseTooLargeError extends Error {
  /** @param {number} maxBytes */
  constructor(maxBytes) {
    super(`response exceeds ${maxBytes} bytes`);
    this.name = 'ResponseTooLargeError';
    this.code = 'RESPONSE_TOO_LARGE';
    this.maxBytes = maxBytes;
  }
}

/**
 * Bounded reading of a `fetch` response. `Response.text()` and `.json()` buffer whatever the other
 * side sends, so one wrong or hostile answer can exhaust the memory of the caller. These readers count
 * bytes while they arrive and stop at the limit. The time is bounded by the signal given to `fetch`:
 * it ends the body too, and its error (`TimeoutError`) is passed on.
 */
export class ResponseBody {
  /** Default for a parsed answer. */
  static MAX_BYTES = 8 * 1024 * 1024;
  /** Kept of an error answer: enough for the platform's error envelope. */
  static MAX_ERROR_BYTES = 16 * 1024;

  /**
   * The whole body as text; {@link ResponseTooLargeError} when it is longer than `maxBytes`.
   * @param {Response} res @param {number} [maxBytes]
   */
  static async text(res, maxBytes = ResponseBody.MAX_BYTES) {
    if (Number(res.headers.get('content-length') ?? 0) > maxBytes) {
      await ResponseBody.discard(res);
      throw new ResponseTooLargeError(maxBytes);
    }
    const { text, complete } = await ResponseBody.#read(res, maxBytes);
    if (!complete) throw new ResponseTooLargeError(maxBytes);
    return text;
  }

  /** The whole body parsed as JSON; a `SyntaxError` when it is not. @param {Response} res @param {number} [maxBytes] @returns {Promise<any>} */
  static async json(res, maxBytes = ResponseBody.MAX_BYTES) {
    return JSON.parse(await ResponseBody.text(res, maxBytes));
  }

  /** The start of a body, for error messages and logs. Never rejects: a body that cannot be read is ''. @param {Response} res @param {number} [maxBytes] */
  static async snippet(res, maxBytes = ResponseBody.MAX_ERROR_BYTES) {
    try {
      return (await ResponseBody.#read(res, maxBytes)).text;
    } catch {
      return '';
    }
  }

  /**
   * What a failed answer says: `<name>: <message>` when the body is the platform's error envelope,
   * otherwise `<name> responded <status>`. Never rejects.
   * @param {Response} res @param {string} name
   */
  static async failure(res, name) {
    const text = await ResponseBody.snippet(res);
    try {
      const message = JSON.parse(text)?.error?.message;
      if (typeof message === 'string' && message) return `${name}: ${message}`;
    } catch { /* not the platform's envelope */ }
    return `${name} responded ${res.status}`;
  }

  /** Let the connection go without reading the body. Never rejects. @param {Response} res */
  static async discard(res) {
    await res.body?.cancel().catch(() => {});
  }

  /** @param {Response} res @param {number} maxBytes @returns {Promise<{ text: string, complete: boolean }>} */
  static async #read(res, maxBytes) {
    if (!res.body) return { text: '', complete: true };
    const reader = res.body.getReader();
    /** @type {Uint8Array[]} */
    const chunks = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { text: ResponseBody.#decode(chunks, size), complete: true };
      size += value.byteLength;
      chunks.push(value);
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        return { text: ResponseBody.#decode(chunks, maxBytes), complete: false };
      }
    }
  }

  /** UTF-8 text without a byte order mark, as `Response.text()` gives it. @param {Uint8Array[]} chunks @param {number} size */
  static #decode(chunks, size) {
    return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, size));
  }
}
