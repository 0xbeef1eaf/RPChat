import type { CapabilityModuleSpec } from '@rp/shared';

export const secretsModule: CapabilityModuleSpec = {
  id: 'secrets',
  version: '1.0.0',
  title: 'Secrets',
  summary: 'Keep API tokens and passwords where you can use them in web requests but never read them back.',
  permission: 'pack',
  apiTypeName: 'SecretsApi',
  typings: `/**
 * A per-character store for credentials. Values are encrypted with the OS keyring and can be
 * written and used but never read: put {{secret:NAME}} in a sdk.web.fetch header and the host fills
 * it in. A value never appears in a result, a log, the action trace or the model's context.
 */
interface SecretsApi {
  /**
   * Ask the user for a secret in a masked field the host draws, and store what they type. The value
   * never passes through your code, so this is the way to get a token from the user.
   * @param name Your name for it, [a-zA-Z0-9_.-]{1,64}. An existing value is replaced.
   * @param opts question: what to ask (say what it is and where to find it); placeholder.
   * @returns true when stored, false when the user dismissed the field or left it empty.
   * @example const ok = await sdk.secrets.request("api-token", { question: "Paste your developer token from example.com → Settings → API." });
   */
  request(name: string, opts?: { question?: string; placeholder?: string }): Promise<boolean>;
  /**
   * Store a value you already have (e.g. migrating one out of sdk.state). The value is redacted from
   * every log of this call, but it did pass through your code: prefer request() for new secrets.
   * @param name [a-zA-Z0-9_.-]{1,64}; replaces an existing value. At most 32 secrets per character.
   * @param value Up to 16384 characters.
   * @example await sdk.secrets.set("api-token", String(old.token)); await sdk.state.delete("token");
   */
  set(name: string, value: string): Promise<void>;
  /** Whether a secret with this name is stored. */
  has(name: string): Promise<boolean>;
  /** Remove a secret. Returns true if it existed. */
  delete(name: string): Promise<boolean>;
  /** The names of your stored secrets (never their values). */
  list(): Promise<string[]>;
}`,
  docs: `Keep credentials out of your code and your state. Always available unless the user switched it off under Settings → Permissions.

- Get a token from the user with \`request(name, { question })\`: the host shows a masked field and stores the answer; you only learn whether it worked.
- Use it as \`{{secret:NAME}}\` inside a \`sdk.web.fetch\` header value. The host fills it in, and scrubs it out of anything the server sends back.
- Secrets belong to this character, survive restarts, and go away when the pack is uninstalled or the character is reset.

\`\`\`ts
if (!(await sdk.secrets.has("api-token"))) {
  if (!(await sdk.secrets.request("api-token", { question: "Paste your example.com API token." }))) return "no token";
}
const r = await sdk.web.fetch("https://api.example.com/me", { headers: { Authorization: "Bearer {{secret:api-token}}" } });
\`\`\``,
  methods: {
    request: { description: 'Ask the user for a secret in a masked field and store it.' },
    set: { description: 'Store a secret value.' },
    has: { description: 'Whether a secret is stored.' },
    delete: { description: 'Remove a secret.' },
    list: { description: 'Names of the stored secrets.' },
  },
};
