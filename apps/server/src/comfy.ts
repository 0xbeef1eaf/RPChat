/**
 * The ComfyUI the server draws pictures (`sdk.images`) and makes clips (`sdk.videos`) with
 * (Settings → Images): its HTTP client, and the one queue both share, so the GPU only ever runs
 * one job of ours at a time (a picture never runs beside a clip).
 */
import { randomUUID } from 'node:crypto';
import type { ImageGenSettings } from '@rp/shared';
import { DEFAULT_IMAGE_GEN_SETTINGS, RpError } from '@rp/shared';

/** How long ComfyUI may take to answer a plain request (not the job itself). */
export const REQUEST_TIMEOUT_MS = 15_000;

export type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export type ComfyResponse = Awaited<ReturnType<Fetch>>;

/** A file a ComfyUI job saved, as its history names it. */
export interface ComfyOutput {
  filename: string;
  subfolder: string;
  type: string;
  /** What the node reported about it (a video's width, height, duration…). */
  metadata?: Record<string, unknown>;
}

/** One node's outputs in ComfyUI's history: pictures and videos both come as `images`. */
export type ComfyNodeOutputs = Record<string, { images?: Array<Record<string, unknown>>; gifs?: Array<Record<string, unknown>>; videos?: Array<Record<string, unknown>> }>;

/** Words for the errors of one kind of job: "picture" / "draw", "video" / "make". */
export interface JobWords {
  noun: string;
  verb: string;
}

export function comfyFailed(reason: string, message: string, extra: Record<string, unknown> = {}): RpError {
  return new RpError('CAPABILITY_FAILED', message, { reason, ...extra } as never);
}

export interface ComfyClientDeps {
  settings(): ImageGenSettings | Promise<ImageGenSettings>;
  fetch?: Fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class ComfyClient {
  readonly clientId = randomUUID();

  constructor(private readonly deps: ComfyClientDeps) {}

  now(): number {
    return (this.deps.now ?? Date.now)();
  }

  sleep(ms: number): Promise<void> {
    return (this.deps.sleep ?? ((t: number) => new Promise<void>((r) => setTimeout(r, t))))(ms);
  }

  async settings(): Promise<ImageGenSettings> {
    return { ...DEFAULT_IMAGE_GEN_SETTINGS, ...(await this.deps.settings()) };
  }

  /** ComfyUI's base URL, or CAPABILITY_FAILED `not-configured`. */
  async baseUrl(): Promise<string> {
    const url = (await this.settings()).comfyUrl.trim().replace(/\/+$/, '');
    if (!url) throw comfyFailed('not-configured', 'No image generator is set up: the user can add a ComfyUI URL under Settings → Images');
    if (!/^https?:\/\//i.test(url)) throw comfyFailed('not-configured', `The image generator URL "${url}" must start with http:// or https:// (Settings → Images)`);
    return url;
  }

  async request(url: string, init: Parameters<Fetch>[1] = {}, timeoutMs = REQUEST_TIMEOUT_MS): Promise<ComfyResponse> {
    const f = this.deps.fetch ?? (globalThis.fetch as unknown as Fetch);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      return await f(url, { ...init, signal: abort.signal });
    } catch (err) {
      throw comfyFailed('unreachable', `The image generator at ${new URL(url).origin} could not be reached: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Whether ComfyUI answers now. */
  async reachable(): Promise<{ available: boolean; reason?: string }> {
    try {
      const res = await this.request(`${await this.baseUrl()}/system_stats`, {}, 5_000);
      return res.ok ? { available: true } : { available: false, reason: `the image generator answered ${res.status}` };
    } catch (err) {
      return { available: false, reason: (err as Error).message };
    }
  }

  /** Queue a graph; answers its prompt id. */
  async queue(base: string, graph: unknown, words: JobWords): Promise<string> {
    const queued = await this.request(`${base}/prompt`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: graph, client_id: this.clientId }) });
    const answer = (await queued.json().catch(() => null)) as { prompt_id?: unknown; error?: { message?: unknown }; node_errors?: unknown } | null;
    if (!queued.ok || typeof answer?.prompt_id !== 'string') {
      const why = typeof answer?.error?.message === 'string' ? answer.error.message : `HTTP ${queued.status}`;
      throw comfyFailed('failed', `The image generator refused the ${words.noun}: ${why}${answer?.node_errors && Object.keys(answer.node_errors as object).length ? ` (${JSON.stringify(answer.node_errors).slice(0, 300)})` : ''}`);
    }
    return answer.prompt_id;
  }

  /**
   * Poll the history until the prompt has an output `pick` takes, fails, or the time is up.
   * `missing` is the error for a job that finished without one.
   */
  async waitForOutput(
    base: string,
    promptId: string,
    opts: { timeoutMs: number; pollMs: number; words: JobWords; missing: string; pick: (outputs: ComfyNodeOutputs) => ComfyOutput | undefined },
  ): Promise<ComfyOutput> {
    const deadline = this.now() + opts.timeoutMs;
    while (this.now() < deadline) {
      await this.sleep(opts.pollMs);
      const res = await this.request(`${base}/history/${encodeURIComponent(promptId)}`);
      if (!res.ok) continue;
      const history = (await res.json().catch(() => null)) as Record<string, { outputs?: ComfyNodeOutputs; status?: { status_str?: string; messages?: unknown[] } }> | null;
      const entry = history?.[promptId];
      if (!entry) continue;
      if (entry.status?.status_str === 'error') {
        const msg = (entry.status.messages ?? []).map((m) => JSON.stringify(m)).join(' ').slice(0, 300);
        throw comfyFailed('failed', `The image generator failed to ${opts.words.verb} the ${opts.words.noun}${msg ? `: ${msg}` : ''}`);
      }
      const out = opts.pick(entry.outputs ?? {});
      if (out) return out;
      if (entry.status?.status_str === 'success') throw comfyFailed('failed', opts.missing);
    }
    throw comfyFailed('failed', `The ${opts.words.noun} was not ready within ${Math.round(opts.timeoutMs / 1000)} s`);
  }

  /** The bytes of an output file. */
  async fetchOutput(base: string, out: ComfyOutput, maxBytes: number, words: JobWords): Promise<Buffer> {
    const view = await this.request(`${base}/view?${new URLSearchParams({ filename: out.filename, subfolder: out.subfolder, type: out.type }).toString()}`, {}, 60_000);
    if (!view.ok) throw comfyFailed('failed', `The ${words.noun} could not be fetched from the image generator (HTTP ${view.status})`);
    const bytes = Buffer.from(await view.arrayBuffer());
    if (bytes.length === 0 || bytes.length > maxBytes) throw comfyFailed('failed', `The image generator sent an empty or oversized ${words.noun}`);
    return bytes;
  }

  /** Upload a picture to ComfyUI's input folder (`overwrite`); answers the name a workflow uses. */
  async upload(base: string, data: Uint8Array, name: string, what: string): Promise<string> {
    const form = new FormData();
    form.append('image', new Blob([new Uint8Array(data)]), name);
    form.append('overwrite', 'true');
    const res = await this.request(`${base}/upload/image`, { method: 'POST', body: form }, 60_000);
    const body = (await res.json().catch(() => null)) as { name?: unknown; subfolder?: unknown } | null;
    if (!res.ok || typeof body?.name !== 'string') throw comfyFailed('failed', `The ${what} could not be uploaded to the image generator (HTTP ${res.status})`);
    return typeof body.subfolder === 'string' && body.subfolder ? `${body.subfolder}/${body.name}` : body.name;
  }
}

/** One ComfyUI job at a time, pictures and clips alike, in the order they came. */
export class GpuQueue {
  private chain: Promise<unknown> = Promise.resolve();
  private pending = 0;

  /** Jobs waiting or running. */
  get size(): number {
    return this.pending;
  }

  run<T>(job: () => Promise<T>): Promise<T> {
    this.pending++;
    const run = this.chain.then(job).finally(() => {
      this.pending--;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}
