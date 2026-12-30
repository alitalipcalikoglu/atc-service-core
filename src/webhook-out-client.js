import { ConfigError } from './config.js';
import { ResponseBody } from './response-body.js';

/** @typedef {{ url: string, apiKey: string, timeoutMs: number }} WebhookOutTarget */

/**
 * Sends one event to atc-webhook-out (`POST /v1/events`). The caller gives the idempotency key and
 * repeats it on a retry, so an event whose answer was lost never fans out twice. One attempt: retrying
 * is the caller's part (`EventPublisher` from memory, `Outbox` from a table).
 */
export class WebhookOutClient {
  static TIMEOUT_MS = 5_000;

  /** @param {WebhookOutTarget} target @param {typeof fetch} [fetchImpl] */
  constructor(target, fetchImpl = fetch) {
    this.target = target;
    this.fetch = fetchImpl;
  }

  /**
   * `WEBHOOK_OUT_URL` and `WEBHOOK_OUT_API_KEY`, both or neither (a key with `publish` or `write` on atc-webhook-out), and
   * `WEBHOOK_OUT_TIMEOUT_MS`. The URL is https only; http needs `ALLOW_INSECURE_URLS=true` (a local install).
   * @param {import('./config.js').EnvReader} r
   * @param {{ timeoutMs?: number, maxTimeoutMs?: number, minKeyLength?: number }} [o] `timeoutMs`: the default.
   * @returns {WebhookOutTarget|null}
   */
  static parseEnv(r, { timeoutMs = WebhookOutClient.TIMEOUT_MS, maxTimeoutMs, minKeyLength = 1 } = {}) {
    const url = r.url('WEBHOOK_OUT_URL');
    const apiKey = r.optional('WEBHOOK_OUT_API_KEY');
    if (!url && !apiKey) return null;
    if (!url || !apiKey) throw new ConfigError('WEBHOOK_OUT_URL and WEBHOOK_OUT_API_KEY must be set together');
    if (apiKey.length < minKeyLength) throw new ConfigError(`WEBHOOK_OUT_API_KEY must be at least ${minKeyLength} characters`);
    return { url, apiKey, timeoutMs: r.integer('WEBHOOK_OUT_TIMEOUT_MS', timeoutMs, { min: 500, max: maxTimeoutMs }) };
  }

  /**
   * Resolves when atc-webhook-out accepted the event; rejects with a readable message otherwise.
   * @param {{ key: string, type: string, data: unknown }} event @param {{ signal?: AbortSignal }} [o] `signal`: give up early.
   */
  async send({ key, type, data }, { signal } = {}) {
    const { url, apiKey, timeoutMs } = this.target;
    const deadline = AbortSignal.timeout(timeoutMs);
    const res = await this.fetch(`${url}/v1/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', 'idempotency-key': key },
      body: JSON.stringify({ type, data }),
      redirect: 'error',
      signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    });
    if (!res.ok) throw new Error(await ResponseBody.failure(res, 'atc-webhook-out'));
    await ResponseBody.discard(res);
  }
}
