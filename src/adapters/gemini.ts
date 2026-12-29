// Gemini single-stage transcription (research.md; contracts/asr-provider.interface.ts).
//
// Audio goes up through the Files API as raw bytes rather than inline base64:
// base64-encoding a long voice note would burn the free plan's ~10 ms CPU
// budget, while passing an ArrayBuffer through fetch costs almost nothing.
import type { Deps } from './deps';
import { HttpError, fetchWithRetry, type RetryPolicy } from './http';

const API = 'https://generativelanguage.googleapis.com';

export class TranscriptionError extends Error {
  constructor(
    /** Stable machine code → jobs.error_code. */
    public readonly code: string,
    message: string,
    public readonly retryable: boolean = true,
  ) {
    super(message);
  }
}

export interface GeminiConfig {
  apiKey: string;
  /** Optional second key, used while `apiKey` is out of quota (429). */
  backupApiKey?: string;
  model: string;
  fallbackModel?: string;
  prompt: string;
  promptVersion: string;
}

export interface TranscriptionResult {
  raw: string;
  clean: string;
  /** e.g. "gemini-single:gemini-3.5-flash" → jobs.asr_provider. */
  provider: string;
  promptVersion: string;
  asrMs: number;
}

/** Where used-up daily quotas are remembered. Slot 0 is `apiKey`, slot 1 `backupApiKey`. */
export interface QuotaMemory {
  isQuotaUsedUp(slot: number, model: string): Promise<boolean>;
  markQuotaUsedUp(slot: number, model: string, seconds: number): Promise<void>;
}

export interface TranscribeOptions {
  durationSec: number;
  /** Called at most once, with the fallback model's text, while the main model is still working. */
  onDraft?: (draft: { raw: string; clean: string }) => Promise<void>;
}

/** Upload plus fallback takes 8–9 s, so starting it here puts a draft on screen at about 10 s. */
export const DRAFT_AFTER_MS = 1_500;

/** 60 s for short notes, up to 3 min for long ones. A 429 moves to the next key instead of retrying. */
const mainPolicy = (durationSec: number): RetryPolicy => ({
  timeoutMs: Math.min(180_000, 60_000 + durationSec * 500),
  attempts: 2,
  baseDelayMs: 2_000,
  retry429: false,
});
const FALLBACK_POLICY: RetryPolicy = { timeoutMs: 60_000, attempts: 2, baseDelayMs: 1_000, retry429: false };
const FILES_POLICY: RetryPolicy = { timeoutMs: 60_000, attempts: 3, baseDelayMs: 1_000 };

interface GeminiFile {
  name: string; // "files/abc123"
  uri: string;
  mimeType: string;
  state?: 'STATE_UNSPECIFIED' | 'PROCESSING' | 'ACTIVE' | 'FAILED';
}

/** Seconds until a used-up daily quota resets; null for any other 429 (such as per-minute limits). */
export function dailyQuotaReset(body: string): number | null {
  if (!/"quotaId":\s*"[^"]*PerDay/.test(body)) return null;
  const delay = body.match(/"retryDelay":\s*"(\d+(?:\.\d+)?)s"/);
  return delay ? Number(delay[1]) : null;
}

export function createGemini(config: GeminiConfig, quota: QuotaMemory, deps: Pick<Deps, 'fetch' | 'sleep' | 'now' | 'log'>) {
  const keys = [config.apiKey, config.backupApiKey].filter((k): k is string => !!k);
  const authFor = (slot: number) => ({ 'x-goog-api-key': keys[slot]! });

  async function upload(slot: number, audio: ArrayBuffer, mimeType: string, displayName: string): Promise<GeminiFile> {
    const start = await fetchWithRetry(
      deps,
      `${API}/upload/v1beta/files`,
      {
        method: 'POST',
        headers: {
          ...authFor(slot),
          'content-type': 'application/json',
          'x-goog-upload-protocol': 'resumable',
          'x-goog-upload-command': 'start',
          'x-goog-upload-header-content-length': String(audio.byteLength),
          'x-goog-upload-header-content-type': mimeType,
        },
        body: JSON.stringify({ file: { display_name: displayName } }),
      },
      FILES_POLICY,
    );
    const uploadUrl = start.headers.get('x-goog-upload-url');
    if (!uploadUrl) throw new TranscriptionError('GEMINI_UPLOAD', 'Files API returned no upload URL');
    const done = await fetchWithRetry(
      deps,
      uploadUrl,
      {
        method: 'POST',
        headers: { 'x-goog-upload-offset': '0', 'x-goog-upload-command': 'upload, finalize' },
        body: audio,
      },
      FILES_POLICY,
    );
    const { file } = (await done.json()) as { file?: GeminiFile };
    if (!file?.uri) throw new TranscriptionError('GEMINI_UPLOAD', 'Files API returned no file');
    return file;
  }

  async function waitActive(slot: number, file: GeminiFile): Promise<GeminiFile> {
    let current = file;
    for (let i = 0; current.state === 'PROCESSING' && i < 30; i++) {
      await deps.sleep(1_000);
      const res = await fetchWithRetry(deps, `${API}/v1beta/${file.name}`, { headers: authFor(slot) }, FILES_POLICY);
      current = (await res.json()) as GeminiFile;
    }
    if (current.state === 'PROCESSING') throw new TranscriptionError('GEMINI_UPLOAD', 'file still processing after 30 s');
    if (current.state === 'FAILED') throw new TranscriptionError('GEMINI_UPLOAD', 'file processing failed', false);
    return current;
  }

  async function remove(slot: number, file: GeminiFile): Promise<void> {
    try {
      await deps.fetch(`${API}/v1beta/${file.name}`, {
        method: 'DELETE',
        headers: authFor(slot),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (e) {
      // Files expire on their own after 48 h; a failed delete only shortens nothing.
      deps.log('gemini_file_delete_failed', { file: file.name, error: String(e) });
    }
  }

  async function generate(slot: number, model: string, file: GeminiFile, policy: RetryPolicy, signal?: AbortSignal) {
    const res = await fetchWithRetry(
      deps,
      `${API}/v1beta/models/${model}:generateContent`,
      {
        method: 'POST',
        signal,
        headers: { ...authFor(slot), 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [
            { role: 'user', parts: [{ fileData: { mimeType: file.mimeType, fileUri: file.uri } }, { text: config.prompt }] },
          ],
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: 'OBJECT',
              properties: { verbatim: { type: 'STRING' }, formatted: { type: 'STRING' } },
              required: ['verbatim', 'formatted'],
            },
          },
        }),
      },
      policy,
    );
    const data = (await res.json()) as {
      candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
    };
    const candidate = data.candidates?.[0];
    const text = candidate?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
    let parsed: { verbatim?: unknown; formatted?: unknown };
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new TranscriptionError('GEMINI_BAD_OUTPUT', `unparseable output (finishReason=${candidate?.finishReason})`);
    }
    if (typeof parsed.verbatim !== 'string' || typeof parsed.formatted !== 'string') {
      throw new TranscriptionError('GEMINI_BAD_OUTPUT', 'output is missing verbatim/formatted strings');
    }
    return { raw: parsed.verbatim, clean: parsed.formatted };
  }

  return {
    /**
     * The main model on each key in turn, skipping keys whose daily quota is
     * used up. If it is slow, the fallback model supplies a draft meanwhile; if
     * it is overloaded or out of quota, the fallback's text is the result.
     */
    async transcribe(audio: ArrayBuffer, mimeType: string, correlationId: string, opts: TranscribeOptions): Promise<TranscriptionResult> {
      const t0 = deps.now();
      // Uploaded files belong to a key's project, so each key needs its own upload.
      const uploads = new Map<number, Promise<GeminiFile>>();
      const uploaded = (slot: number) => {
        let file = uploads.get(slot);
        if (!file) {
          file = upload(slot, audio, mimeType, `voicescribe-${correlationId}`).then((f) => waitActive(slot, f));
          uploads.set(slot, file);
        }
        return file;
      };

      const run = async (model: string, policy: RetryPolicy, signal?: AbortSignal) => {
        let last = new HttpError(429, 'daily quota used up on every key', true);
        for (let slot = 0; slot < keys.length; slot++) {
          if (await quota.isQuotaUsedUp(slot, model)) continue;
          try {
            return { ...(await generate(slot, model, await uploaded(slot), policy, signal)), model };
          } catch (e) {
            if (!(e instanceof HttpError)) throw e;
            if (e.status === 429) {
              last = e;
              const seconds = dailyQuotaReset(e.body);
              if (seconds !== null) await quota.markQuotaUsedUp(slot, model, seconds);
              deps.log('gemini_quota', { correlation_id: correlationId, slot, model, resets_in_s: seconds });
            } else if (slot > 0 && !e.retryable && !signal?.aborted) {
              // A bad backup key must not block the fallback model.
              deps.log('gemini_backup_key_failed', { correlation_id: correlationId, model, status: e.status });
            } else {
              throw e; // overload and bad requests are the same on every key
            }
          }
        }
        throw last;
      };

      const fallbackModel = config.fallbackModel !== config.model ? config.fallbackModel : undefined;
      const stopFallback = new AbortController();
      let fallback: ReturnType<typeof run> | undefined;
      const startFallback = (model: string) =>
        (fallback ??= run(model, FALLBACK_POLICY, stopFallback.signal).catch((e) => {
          fallback = undefined; // a failed draft may be tried again as the result
          throw e;
        }));

      let mainSettled = false;
      const main = run(config.model, mainPolicy(opts.durationSec)).finally(() => {
        mainSettled = true;
      });
      const mainEnded = main.then(
        () => {},
        () => {},
      );

      const { onDraft } = opts;
      const draft = (async () => {
        if (!fallbackModel || !onDraft) return;
        await Promise.race([deps.sleep(DRAFT_AFTER_MS), mainEnded]);
        if (mainSettled) return;
        const text = await startFallback(fallbackModel);
        if (mainSettled) return;
        await onDraft(text);
        deps.log('draft_sent', { correlation_id: correlationId, model: fallbackModel, ms: deps.now() - t0 });
      })().catch((e) => {
        if (!mainSettled) deps.log('draft_failed', { correlation_id: correlationId, error: e instanceof HttpError ? `HTTP ${e.status}` : 'other' });
      });

      try {
        let out;
        try {
          out = await main;
        } catch (e) {
          const overloaded = e instanceof HttpError && e.retryable;
          // Any other failure is final, unless a draft is already there to deliver.
          if (!fallbackModel || !(overloaded || fallback)) throw e;
          deps.log('gemini_fallback', { correlation_id: correlationId, from: config.model, to: fallbackModel, status: e instanceof HttpError ? e.status : null });
          out = await startFallback(fallbackModel);
        }
        return {
          raw: out.raw,
          clean: out.clean,
          provider: `gemini-single:${out.model}`,
          promptVersion: config.promptVersion,
          asrMs: deps.now() - t0,
        };
      } catch (e) {
        if (e instanceof TranscriptionError) throw e;
        if (e instanceof HttpError) {
          throw new TranscriptionError(e.retryable ? 'GEMINI_UNAVAILABLE' : 'GEMINI_REJECTED', e.message, e.retryable);
        }
        throw new TranscriptionError('GEMINI_ERROR', e instanceof Error ? e.message : String(e));
      } finally {
        stopFallback.abort();
        await draft; // a draft edit still in flight must land before the final text
        await Promise.all([...uploads].map(([slot, file]) => file.then((f) => remove(slot, f), () => {})));
      }
    },
  };
}

export type Gemini = ReturnType<typeof createGemini>;
