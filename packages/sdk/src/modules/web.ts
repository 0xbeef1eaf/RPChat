import type { CapabilityModuleSpec } from '@rp/shared';

export const webModule: CapabilityModuleSpec = {
  id: 'web',
  version: '1.2.0',
  title: 'Web access',
  summary: 'Fetch web pages/APIs and RSS feeds (any site, or only the sites the user allowlisted), get the weather, and receive webhooks on a public callback URL.',
  permission: 'pack',
  apiTypeName: 'WebApi',
  typings: `/**
 * Reach the internet. fetch() and rss() are allowed silently for hostnames on the user's
 * allowlist (Settings > Web) when they set one — other hosts then throw PERMISSION_DENIED; with no allowlist any http(s) host works. weather() is always allowed.
 * Responses are text only and size-capped; there is no browser, no JavaScript, no cookies.
 */
interface WebApi {
  /**
   * HTTP request to an http(s) URL. Returns the body as text (HTML, JSON, ...). 20 s timeout.
   * @param url Absolute http(s) URL.
   * @param opts method: 'GET' (default), 'HEAD', 'POST', 'PUT', 'PATCH' or 'DELETE';
   *   headers: extra request headers — a value may contain {{secret:NAME}} placeholders, filled by the host from
   *   sdk.secrets (Authorization can only be set this way or through auth); body: request body (string; not for GET/HEAD);
   *   auth: id of an sdk.oauth connection — the host adds its bearer token, refreshing it when needed;
   *   maxBytes: truncate the body after this many bytes (default from settings, 512 KiB).
   * @returns HTTP status, lower-cased response headers and the (possibly truncated) body text (empty for HEAD).
   *   Any secret the request used is replaced by [secret:NAME] wherever the response or an error echoes it.
   * @example const r = await sdk.web.fetch("https://api.github.com/repos/torvalds/linux"); return JSON.parse(r.text).stargazers_count;
   * @example await sdk.web.fetch("https://api.example.com/items/7", { method: "PUT", headers: { Authorization: "Bearer {{secret:api-token}}", "Content-Type": "application/json" }, body: JSON.stringify({ done: true }) });
   * @example const me = await sdk.web.fetch("https://api.example.com/me", { auth: "example" });
   */
  fetch(url: string, opts?: { method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; headers?: Record<string, string>; body?: string; auth?: string; maxBytes?: number }): Promise<{ status: number; headers: Record<string, string>; text: string }>;
  /**
   * Fetch and parse an RSS or Atom feed.
   * @param url Feed URL.
   * @param limit Max items, newest first. Default 10, max 50.
   * @returns Items with title, link, optional ISO published time and a plain-text summary.
   * @example const items = await sdk.web.rss("https://hnrss.org/frontpage", 5);
   */
  rss(url: string, limit?: number): Promise<Array<{ title: string; link: string; published?: string; summary?: string }>>;
  /**
   * Current weather and a short forecast for a place (via open-meteo; no approval needed).
   * @param place City or address, e.g. "Berlin" or "Kyoto, Japan". Throws NOT_FOUND if it cannot be located.
   * @returns Current conditions in metric units plus a per-day forecast (day is an ISO date).
   * @example const w = await sdk.web.weather("Oslo"); return w.tempC + "°C, " + w.condition;
   */
  weather(place: string): Promise<{ place: string; tempC: number; feelsLikeC: number; condition: string; windKph: number; humidity: number; forecast: Array<{ day: string; minC: number; maxC: number; condition: string }> }>;
  /**
   * A public https URL that services can call back (webhooks, QR pairing). Every GET, POST or PUT to it
   * (or to a path below it) arrives as the 'web-callback' event { id, method, path, query, headers, body },
   * for you alone; subscribe with sdk.events.on("web-callback", ..., { filter: { id } }). The caller gets
   * 200 with a short fixed body (or your reply). Bodies over 64 KiB get 413; more than 30 requests a minute get 429.
   * The first URL for a character asks the user. The URL comes from the user's own tunnel (Settings), the
   * app's Cloudflare tunnel (Settings → Companion), or a Cloudflare quick tunnel; a quick tunnel URL changes
   * each time the app starts, so ask again after a restart and use it for callbacks that come soon (pairing),
   * not ones months away. Throws CAPABILITY_FAILED when none is set up, PERMISSION_DENIED when the user says no.
   * @param id Your name for it, [a-zA-Z0-9_.-]{1,64}. The same id gives the same URL (while the public base stays the same). At most 8 per character.
   * @param opts rotate: true makes a new token (the old URL stops working); reply: what callers get back,
   *   a string (text/plain) or { body, contentType: 'text/plain' | 'application/json' } up to 4096 characters; null clears it.
   * @returns The URL, e.g. "https://quiet-words.trycloudflare.com/cb/Xk3…".
   * @example const url = await sdk.web.callbackUrl("lovense");
   * await sdk.events.on("web-callback", async (input) => { await sdk.state.set("toy", JSON.parse(String(input.data.body))); }, { filter: { id: "lovense" } });
   */
  callbackUrl(id: string, opts?: { rotate?: boolean; reply?: string | { body: string; contentType?: 'text/plain' | 'application/json' } | null }): Promise<string>;
  /** Stop a callback URL; requests to it get 404 from now on. Returns true if it existed. */
  revokeCallback(id: string): Promise<boolean>;
  /** Your live callback URLs. url is null while no public base is up (a quick tunnel starts on the next callbackUrl). */
  listCallbacks(): Promise<Array<{ id: string; url: string | null; createdAt: string; lastCalledAt?: string; calls: number }>>;
}`,
  docs: `Read from the internet. Requires the \`web\` capability. If the user configured an allowlist, only those hosts work (others throw PERMISSION_DENIED); otherwise any http(s) site is fine. \`weather()\` always works.

- Prefer APIs and feeds that return JSON/RSS over scraping HTML: responses are plain text, truncated at the size cap, with no JavaScript run.
- Never send the user's private data (state, transcripts, file contents) to a site unless they explicitly asked you to.
- Credentials never go in your code or in \`sdk.state\`: store them with \`sdk.secrets\` and write \`{{secret:NAME}}\` in the header (\`Authorization: "Bearer {{secret:api-token}}"\`), or sign in with \`sdk.oauth\` and pass \`auth: "<id>"\`. A literal Authorization header is refused.
- Keep it to one or two requests per action; a PERMISSION_DENIED means the host is not on the user's allowlist (Settings → Integrations) — do not retry. Network errors and the 20 s timeout throw CAPABILITY_FAILED.

- \`callbackUrl(id)\` gives you a public URL. Requests to it come to you as the \`web-callback\` event \`{ id, method, path, query, headers, body }\`. The first one asks the user. Anyone with the URL can call it, so check what arrives (a signature or a value you sent) before acting on it, and revoke the URL when you are done. It is only as stable as the user's tunnel: with the automatic quick tunnel it changes when the app restarts.

\`\`\`ts
const w = await sdk.web.weather("Lisbon");
const news = await sdk.web.rss("https://hnrss.org/frontpage", 3);
return { weather: w.condition + ", " + w.tempC + "°C", headlines: news.map(n => n.title) };
\`\`\``,
  methods: {
    fetch: { description: 'HTTP request (GET/HEAD/POST/PUT/PATCH/DELETE) to a URL; returns the body text.', dangerous: true },
    rss: { description: 'Fetch and parse an RSS/Atom feed.' },
    weather: { description: 'Current weather and forecast for a place.' },
    callbackUrl: { description: 'Open a public URL whose requests reach this character as web-callback events.', dangerous: true },
    revokeCallback: { description: 'Stop a callback URL.' },
    listCallbacks: { description: 'List this character\'s callback URLs.' },
  },
};
