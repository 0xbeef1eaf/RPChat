/** `sdk.web`: allowlisted http(s) fetch, RSS/Atom, open-meteo weather, and public callback URLs (web-callbacks.ts). */
import type { ActionContext, CapabilityHandler, Json } from '@rp/shared';
import { RpError, characterRef, hasSecretPlaceholder, scrubSecrets } from '@rp/shared';
import { isAllowlisted } from './allowlist.js';
import { parseFeed } from './rss.js';
import { resolveSecretPlaceholders } from './secrets.js';
import type { SecretStore } from './secrets.js';

export const WEB_TIMEOUT_MS = 20_000;
export const WEB_DEFAULT_MAX_BYTES = 512 * 1024;
export const WEB_HARD_MAX_BYTES = 4 * 1024 * 1024;

/** Methods `sdk.web.fetch` sends. Only these carry a body. */
export const WEB_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type WebMethod = (typeof WEB_METHODS)[number];
const BODY_METHODS: ReadonlySet<WebMethod> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** Headers a character may never set, placeholder or not. */
const FORBIDDEN_HEADERS: ReadonlySet<string> = new Set(['host', 'cookie', 'content-length', 'connection', 'transfer-encoding']);

export interface WebHandlerDeps {
  settings(): Promise<{ allowlist: string[]; maxBytes: number }>;
  fetchImpl?: typeof fetch;
  userAgent?: string;
  /** Fills `{{secret:NAME}}` placeholders in request headers. Without it placeholders are an error. */
  secrets?: Pick<SecretStore, 'get'>;
  /** `opts.auth`: the Authorization header of an `sdk.oauth` connection. */
  oauth?: { authorization(owner: string, id: unknown): Promise<{ header: string; token: string }> };
  /** `callbackUrl` / `revokeCallback` / `listCallbacks` (web-callbacks.ts). Without it they fail. */
  callbacks?: { invoke(method: string, args: Json[], owner: string, context: ActionContext): Promise<Json | void> };
}

const CALLBACK_METHODS: ReadonlySet<string> = new Set(['callbackUrl', 'revokeCallback', 'listCallbacks']);

/** Who a request is made for: secrets and OAuth connections are looked up under this character. */
export interface FetchContext {
  owner: string;
}

export interface FetchResult {
  status: number;
  headers: Record<string, string>;
  text: string;
}

const WEATHER_CODES: Array<[number, string]> = [
  [0, 'clear sky'],
  [1, 'mainly clear'],
  [2, 'partly cloudy'],
  [3, 'overcast'],
  [45, 'fog'],
  [48, 'rime fog'],
  [51, 'light drizzle'],
  [53, 'drizzle'],
  [55, 'heavy drizzle'],
  [56, 'freezing drizzle'],
  [57, 'freezing drizzle'],
  [61, 'light rain'],
  [63, 'rain'],
  [65, 'heavy rain'],
  [66, 'freezing rain'],
  [67, 'freezing rain'],
  [71, 'light snow'],
  [73, 'snow'],
  [75, 'heavy snow'],
  [77, 'snow grains'],
  [80, 'rain showers'],
  [81, 'rain showers'],
  [82, 'violent rain showers'],
  [85, 'snow showers'],
  [86, 'heavy snow showers'],
  [95, 'thunderstorm'],
  [96, 'thunderstorm with hail'],
  [99, 'thunderstorm with heavy hail'],
];

export function weatherCondition(code: number | undefined): string {
  if (typeof code !== 'number') return 'unknown';
  return WEATHER_CODES.find(([c]) => c === code)?.[1] ?? `code ${code}`;
}

function httpUrl(v: unknown): string {
  if (typeof v !== 'string') throw new RpError('INVALID_ARGUMENT', 'url must be a string');
  let parsed: URL;
  try {
    parsed = new URL(v);
  } catch {
    throw new RpError('INVALID_ARGUMENT', `Invalid URL: ${v}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new RpError('INVALID_ARGUMENT', 'Only http/https URLs are allowed');
  return parsed.toString();
}

export class WebHandler implements CapabilityHandler {
  readonly moduleId = 'web';

  constructor(private readonly deps: WebHandlerDeps) {}

  /** When the user configured an allowlist, only those hosts may be fetched; empty = any http(s) host. */
  async assertAllowed(url: string): Promise<void> {
    const { allowlist } = await this.deps.settings();
    if (allowlist.length > 0 && !isAllowlisted(url, allowlist)) {
      throw new RpError('PERMISSION_DENIED', `The host of ${url} is not on the user's web allowlist; they can add it under Settings → Integrations → Web access`, { url, allowlist });
    }
  }

  async invoke(method: string, args: Json[], context: ActionContext): Promise<Json | void> {
    if (CALLBACK_METHODS.has(method)) {
      if (!this.deps.callbacks) throw new RpError('CAPABILITY_FAILED', 'Callback URLs are not available in this app');
      return this.deps.callbacks.invoke(method, args, characterRef(context.packId, context.characterId), context);
    }
    if ((method === 'fetch' || method === 'rss') && typeof args[0] === 'string') await this.assertAllowed(args[0]);
    switch (method) {
      case 'fetch':
        return (await this.fetch(httpUrl(args[0]), args[1], { owner: characterRef(context.packId, context.characterId) })) as unknown as Json;
      case 'rss': {
        const limit = typeof args[1] === 'number' && args[1] > 0 ? Math.min(50, Math.round(args[1])) : 10;
        const res = await this.fetch(httpUrl(args[0]), { headers: { accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' } });
        if (res.status >= 400) throw new RpError('CAPABILITY_FAILED', `Feed request failed with HTTP ${res.status}`);
        return parseFeed(res.text, limit) as unknown as Json;
      }
      case 'weather':
        return (await this.weather(args[0])) as unknown as Json;
      default:
        throw new RpError('CAPABILITY_UNKNOWN', `Unknown method sdk.web.${method}`);
    }
  }

  /**
   * One request. `context` names the character it is made for; without it (the host's own calls,
   * like weather) secret placeholders and `auth` are refused.
   *
   * Secrets: a header value may contain `{{secret:NAME}}` placeholders, filled here from the
   * character's secret store; `auth` adds the Authorization header of an OAuth connection. Every
   * value used is scrubbed out of the response headers, body and error messages, so an endpoint
   * that echoes the request cannot hand it back. `Authorization` itself may only be set through a
   * placeholder or `auth` — a literal token in a header is exactly what the secret store is for.
   */
  async fetch(url: string, optionsArg: unknown, context?: FetchContext): Promise<FetchResult> {
    const o = optionsArg && typeof optionsArg === 'object' ? (optionsArg as { method?: unknown; headers?: unknown; body?: unknown; maxBytes?: unknown; auth?: unknown }) : {};
    const method = methodArg(o.method);
    const settings = await this.deps.settings();
    const cap = Math.min(WEB_HARD_MAX_BYTES, settings.maxBytes > 0 ? settings.maxBytes : WEB_DEFAULT_MAX_BYTES);
    const maxBytes = typeof o.maxBytes === 'number' && o.maxBytes > 0 ? Math.min(cap, Math.round(o.maxBytes)) : cap;
    const headers: Record<string, string> = { 'user-agent': this.deps.userAgent ?? 'rpchat/0.1 (+https://github.com/rpchat)' };
    const templated: string[] = [];
    if (o.headers && typeof o.headers === 'object') {
      for (const [k, v] of Object.entries(o.headers as Record<string, unknown>)) {
        if (typeof v !== 'string' || !/^[a-z0-9-]+$/i.test(k) || FORBIDDEN_HEADERS.has(k.toLowerCase())) continue;
        const secret = hasSecretPlaceholder(v);
        if (k.toLowerCase() === 'authorization' && !secret) {
          throw new RpError('INVALID_ARGUMENT', 'Set Authorization through a secret: headers: { Authorization: "Bearer {{secret:NAME}}" } (store it with sdk.secrets.request) or opts.auth for an sdk.oauth connection');
        }
        headers[k] = v;
        if (secret) templated.push(k);
      }
    }
    let used: Record<string, string> = {};
    if (templated.length > 0) {
      if (!context || !this.deps.secrets) throw new RpError('INVALID_ARGUMENT', '{{secret:…}} placeholders are not available here');
      const resolved = await resolveSecretPlaceholders(this.deps.secrets, context.owner, templated.map((k) => headers[k]!));
      templated.forEach((k, i) => {
        headers[k] = resolved.texts[i]!;
      });
      used = resolved.used;
    }
    if (o.auth !== undefined && o.auth !== null) {
      if (!context || !this.deps.oauth) throw new RpError('INVALID_ARGUMENT', 'opts.auth is not available here');
      const auth = await this.deps.oauth.authorization(context.owner, o.auth);
      for (const k of Object.keys(headers)) if (k.toLowerCase() === 'authorization') delete headers[k];
      headers['authorization'] = auth.header;
      used = { ...used, [`oauth:${String(o.auth)}`]: auth.token };
    }
    if (o.body !== undefined && o.body !== null && !BODY_METHODS.has(method)) throw new RpError('INVALID_ARGUMENT', `A ${method} request cannot have a body`);
    if (o.body !== undefined && o.body !== null && typeof o.body !== 'string') throw new RpError('INVALID_ARGUMENT', 'body must be a string (JSON.stringify objects first)');
    const scrub = (text: string): string => (Object.keys(used).length > 0 ? scrubSecrets(text, used) : text);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEB_TIMEOUT_MS);
    try {
      const init: RequestInit = { method, headers, signal: controller.signal, redirect: 'follow' };
      if (typeof o.body === 'string' && BODY_METHODS.has(method)) init.body = o.body;
      const res = await (this.deps.fetchImpl ?? fetch)(url, init);
      const text = method === 'HEAD' ? '' : await readCapped(res, maxBytes);
      const outHeaders: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        outHeaders[k] = scrub(v);
      });
      return { status: res.status, headers: outHeaders, text: scrub(text) };
    } catch (err) {
      if ((err as Error).name === 'AbortError') throw new RpError('CAPABILITY_FAILED', `Request to ${url} timed out after ${WEB_TIMEOUT_MS} ms`);
      // Not chained as the cause: undici quotes an invalid header value in its message, secret or not.
      throw new RpError('CAPABILITY_FAILED', `Request to ${url} failed: ${scrub((err as Error).message)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async weather(placeArg: unknown): Promise<Json> {
    if (typeof placeArg !== 'string' || placeArg.trim().length === 0) throw new RpError('INVALID_ARGUMENT', 'place must be a non-empty string');
    const place = placeArg.trim();
    const geo = await this.json(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(place)}&count=1&language=en&format=json`);
    const hit = (geo as { results?: Array<{ name: string; latitude: number; longitude: number; country?: string; admin1?: string }> }).results?.[0];
    if (!hit) throw new RpError('NOT_FOUND', `No place named "${place}" found`);
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${hit.latitude}&longitude=${hit.longitude}` +
      '&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,relative_humidity_2m' +
      '&daily=temperature_2m_min,temperature_2m_max,weather_code&forecast_days=5&timezone=auto';
    const data = (await this.json(url)) as {
      current?: { temperature_2m?: number; apparent_temperature?: number; weather_code?: number; wind_speed_10m?: number; relative_humidity_2m?: number };
      daily?: { time?: string[]; temperature_2m_min?: number[]; temperature_2m_max?: number[]; weather_code?: number[] };
    };
    const c = data.current ?? {};
    const d = data.daily ?? {};
    const forecast = (d.time ?? []).map((day, i) => ({
      day,
      minC: d.temperature_2m_min?.[i] ?? null,
      maxC: d.temperature_2m_max?.[i] ?? null,
      condition: weatherCondition(d.weather_code?.[i]),
    }));
    return {
      place: [hit.name, hit.admin1, hit.country].filter((p): p is string => typeof p === 'string' && p.length > 0).join(', '),
      tempC: c.temperature_2m ?? null,
      feelsLikeC: c.apparent_temperature ?? null,
      condition: weatherCondition(c.weather_code),
      windKph: c.wind_speed_10m ?? null,
      humidity: c.relative_humidity_2m ?? null,
      forecast,
    };
  }

  private async json(url: string): Promise<unknown> {
    const res = await this.fetch(url, { headers: { accept: 'application/json' } });
    if (res.status >= 400) throw new RpError('CAPABILITY_FAILED', `Weather service answered HTTP ${res.status}`);
    try {
      return JSON.parse(res.text) as unknown;
    } catch {
      throw new RpError('CAPABILITY_FAILED', 'Weather service returned invalid JSON');
    }
  }
}

function methodArg(v: unknown): WebMethod {
  if (v === undefined || v === null) return 'GET';
  const m = typeof v === 'string' ? v.toUpperCase() : '';
  if (!(WEB_METHODS as readonly string[]).includes(m)) throw new RpError('INVALID_ARGUMENT', `method must be one of ${WEB_METHODS.join(', ')}`);
  return m as WebMethod;
}

async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    const remaining = maxBytes - total;
    if (value.byteLength >= remaining) {
      chunks.push(value.subarray(0, Math.max(0, remaining)));
      total += Math.max(0, remaining);
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}
