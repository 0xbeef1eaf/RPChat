import type { CapabilityModuleSpec } from '@rp/shared';

export const oauthModule: CapabilityModuleSpec = {
  id: 'oauth',
  version: '1.0.0',
  title: 'OAuth sign-in',
  summary: 'Sign the user in to a web service with OAuth 2 in their browser, then call its API with sdk.web.fetch({ auth }).',
  permission: 'pack',
  apiTypeName: 'OauthApi',
  typings: `/**
 * OAuth 2 authorization-code sign-in (PKCE by default). connect() opens the user's browser on the
 * service's login page and waits for the redirect on http://127.0.0.1:<port><path>; the host then
 * exchanges the code and keeps the tokens in this character's secret store. You never see a token:
 * pass auth: "<id>" to sdk.web.fetch and the host adds the bearer header, refreshing it when it expires.
 */
interface OauthApi {
  /**
   * Start a sign-in and wait for it (up to timeoutMs; the wait does not count against your action's time).
   * @param opts id: your name for the connection ([a-zA-Z0-9_.-]{1,64}); authUrl, tokenUrl: the provider's
   *   endpoints (https); clientId; clientSecret: only for confidential clients — write "{{secret:NAME}}" to use a
   *   stored secret; scopes; pkce (default true); redirectPort: a fixed loopback port (1024–65535) when the provider
   *   needs the redirect URI registered exactly (default: a random free port); redirectPath (default "/callback");
   *   extraAuthParams: extra query parameters for the login page; timeoutMs (default 300000, max 540000).
   * @returns connected; redirectUri used; granted scopes and expiresAt when connected; error ('timeout', 'access_denied', …) when not.
   * @example const r = await sdk.oauth.connect({ id: "example", authUrl: "https://sso.example.com/auth", tokenUrl: "https://sso.example.com/token",
   *   clientId: "my-app", scopes: ["profile", "items:write"], redirectPort: 47823 });
   */
  connect(opts: { id: string; authUrl: string; tokenUrl: string; clientId: string; clientSecret?: string; scopes?: string[] | string; pkce?: boolean; redirectPort?: number; redirectPath?: string; extraAuthParams?: Record<string, string>; timeoutMs?: number }): Promise<{ connected: boolean; redirectUri?: string; scopes?: string[]; expiresAt?: string; error?: string }>;
  /** Whether a connection exists, its scopes, whether it can refresh itself, and when the current token expires. */
  status(id: string): Promise<{ connected: boolean; scopes?: string[]; refreshable?: boolean; expiresAt?: string; connectedAt?: string }>;
  /** Forget a connection's tokens. Returns true if there was one. */
  disconnect(id: string): Promise<boolean>;
  /**
   * The redirect URI a fixed port gives, to register with the provider before the first connect().
   * @example return await sdk.oauth.redirectUri({ redirectPort: 47823 }); // "http://127.0.0.1:47823/callback"
   */
  redirectUri(opts: { redirectPort: number; redirectPath?: string }): Promise<string>;
}`,
  docs: `Sign the user in to a service instead of asking them to paste a token. Requires the service to support OAuth 2 authorization code with a loopback redirect (most do; some need the exact redirect URI registered — use a fixed \`redirectPort\` and \`redirectUri()\`).

- Tell the user before \`connect()\`: it opens their browser. Call \`status(id)\` first and skip it when already connected.
- Then call the API with \`sdk.web.fetch(url, { auth: id })\`. The web allowlist applies to the login and token hosts too.
- A refused refresh removes the connection: \`fetch\` then fails with CAPABILITY_FAILED saying so, and you call \`connect()\` again.

\`\`\`ts
const st = await sdk.oauth.status("example");
if (!st.connected) {
  const r = await sdk.oauth.connect({ id: "example", authUrl: "https://sso.example.com/auth", tokenUrl: "https://sso.example.com/token", clientId: "my-app", scopes: ["profile"] });
  if (!r.connected) return "sign-in failed: " + r.error;
}
return JSON.parse((await sdk.web.fetch("https://api.example.com/me", { auth: "example" })).text);
\`\`\``,
  methods: {
    connect: { description: "Sign the user in with OAuth 2 in their browser.", dangerous: true },
    status: { description: 'Status of an OAuth connection.' },
    disconnect: { description: 'Forget an OAuth connection.' },
    redirectUri: { description: 'The loopback redirect URI for a fixed port.' },
  },
};
