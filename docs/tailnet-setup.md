# Tailscale Network Setup Guide

RPChat connects your headless server (`rpchat-server`), desktop app (`@rp/desktop`), and mobile app (`apps/companion`) over an **app-local userspace Tailscale network (`tsnet`) by default**, with **end-to-end pinned TLS (`wss://`)** inside the WireGuard tunnel.

- **No root or host `tailscaled` needed** on the server or desktop. The desktop app never uses the machine's system Tailscale: it reaches tailnet addresses only through its own bundled node (`rp-tsnet`). A build without `rp-tsnet` says *reinstall RPChat* instead of falling back to system Tailscale. (Developers only: `RP_TAILNET=0` makes the desktop dial tailnet addresses directly, which needs system Tailscale.)
- **No separate Tailscale VPN app, Android `VpnService`, or iOS `NetworkExtension` needed** on your phone.
- **Direct peer-to-peer on the same LAN**, and automatic NAT traversal / relay coordination via Tailscale when away from home.

---

## How is the tailnet created? Does it require user interaction?

**Yes — once, to create or connect your tailnet account/control plane.** After that one-time setup, everything else can be **100% automated** with zero logins or manual approvals when adding devices:

| Setup mode | One-time human setup | Per-device pairing (desktop & phone) |
|---|---|---|
| **1. Tailscale Cloud — Automated (Recommended)** | Sign in once at `login.tailscale.com`, enable MagicDNS, paste `tagOwners`, create one OAuth client | **Zero login, zero approval** — `rpchat-server pair` embeds a single-use pre-authorized key in the QR code |
| **2. Self-hosted Headscale** | Run Headscale, create a user & API key once | **Zero login, zero approval** — server owns the control plane and embeds single-use pre-auth keys in QR codes |
| **3. Tailscale Cloud — Simple (No OAuth)** | Sign in once at `login.tailscale.com`, enable MagicDNS | Server prints a one-time login QR/URL on first boot; each phone/desktop taps **Sign in to Tailscale** once |

> **Why can't the server create a Tailscale.com account automatically?**  
> Tailscale Cloud does not expose an unauthenticated account-creation API — a human must authenticate once with an identity provider (Google, GitHub, Apple, Microsoft, passkey, etc.) to own a tailnet. Once your tailnet exists and you hand `rpchat-server` an OAuth client (or run Headscale), the server owns node enrollment, approval, and cleanup via API.

---

## Guided Interactive Setup Wizard (Fastest)

Run the built-in interactive walkthrough on the server machine before starting or installing the service:

```bash
pnpm build:packages && pnpm build:tsnet
node apps/server/dist/cli.js init
# (or if already installed via systemd: rpchat-server init)
```

The wizard walks you step-by-step through choosing a mode, pasting the required ACL block (for automated OAuth mode), verifying your API credentials live, and writing `~/.config/rpchat-server/env` (or `--env /etc/rpchat-server/env` for a system service) with `0600` permissions.

---

## Mode 1: Tailscale Cloud — Automated (Recommended)

Gives you **zero-login, zero-approval QR pairing** and automatic server self-enrollment using a non-expiring Tailscale OAuth client.

### Step 1 — Create your tailnet & enable MagicDNS
1. Go to **https://login.tailscale.com** and sign in (free for personal use).
2. Open the Tailscale Admin Console (**https://login.tailscale.com/admin**).
3. Go to **DNS** and make sure **MagicDNS** is enabled so your server gets a stable `*.ts.net` hostname.

### Step 2 — Add RPChat tags in Access Controls (ACLs)
In **Admin Console → Access Controls**, add `tagOwners` (and optionally a least-privilege ACL rule so RPChat clients can only talk to the RPChat server port):

```json
{
  "tagOwners": {
    "tag:rpchat-server": ["autogroup:admin"],
    "tag:rpchat-client": ["autogroup:admin"]
  },
  "acls": [
    {
      "action": "accept",
      "src": ["tag:rpchat-client"],
      "dst": ["tag:rpchat-server:47841"]
    }
  ]
}
```

*(If you already have an `"acls"` section allowing `autogroup:member` to `*:*`, keep your existing rules and just add the `tagOwners` block and the `tag:rpchat-client` rule above.)*

### Step 3 — Create an OAuth client
1. Open **Admin Console → Settings → OAuth clients → Generate OAuth client**.
2. Enable these scopes:
   - **`auth_keys`** (Write) — lets `rpchat-server` mint 10-minute, single-use, `preauthorized: true` auth keys for itself and for every pairing QR code.
   - **`devices:core`** (Write) — lets `rpchat-server` list tailnet devices, approve pending nodes, and remove tailnet nodes when clients are revoked.
3. Under **Tags**, select both `tag:rpchat-server` and `tag:rpchat-client`.
4. Copy the **Client ID** (`k...`) and **Client Secret** (`tskey-client-...`).

### Step 4 — Configure & start `rpchat-server`
Run `rpchat-server init` (or add these lines to `~/.config/rpchat-server/env` / `/etc/rpchat-server/env`):

```ini
RP_TAILNET_HOSTNAME=rpchat-server
TS_OAUTH_CLIENT_ID=k...
TS_OAUTH_CLIENT_SECRET=tskey-client-...
TS_SERVER_TAGS=tag:rpchat-server
TS_CLIENT_TAGS=tag:rpchat-client
```

Install & start the headless systemd service:

```bash
deploy/systemd/install.sh --user
# or system-wide:
sudo deploy/systemd/install.sh --system
```

On first start, `rpchat-server` automatically mints its own pre-authorized enrollment key and joins your tailnet.

### Step 5 — Pair desktop & phone (zero login!)
```bash
rpchat-server pair
```

- **Phone**: Open RPChat Companion → **Scan the code**. Because a single-use pre-authorized Tailscale key is embedded in the QR code, the phone joins your tailnet and connects over pinned `wss://` automatically with **no Tailscale login prompt**.
- **Desktop**: Open **Settings → Server**, paste the JSON invite, and click **Pair & Connect**.

---

## Mode 2: Self-Hosted Headscale (Server-Owned Control Plane)

If you don't want to use `tailscale.com` at all, run [Headscale](https://headscale.net) on your server or VPS:

1. Create a Headscale user and API key:
   ```bash
   headscale users create rpchat
   headscale apikeys create --expiration 365d
   ```
2. Run `rpchat-server init` (choose **Self-hosted Headscale**) or put these in your env file:
   ```ini
   RP_TAILNET_HOSTNAME=rpchat-server
   TS_CONTROL_URL=https://headscale.example.com
   HEADSCALE_API_KEY=<api-key>
   HEADSCALE_USER=rpchat
   ```
3. Start `rpchat-server` and run `rpchat-server pair`. The invite embeds both `tailnetControlUrl` and a freshly minted single-use Headscale pre-auth key so desktop and mobile automatically join your Headscale server with zero manual registration.

---

## Mode 3: Tailscale Cloud — Simple (No OAuth / ACL Edits)

If you want the fastest setup without touching ACLs or OAuth clients:

1. Create a free Tailscale account at **https://login.tailscale.com** and enable **MagicDNS**.
2. Start `rpchat-server` (`deploy/systemd/install.sh --user` or `pnpm start:server -- --pair`).
3. Run `rpchat-server status` — on first run it displays a Tailscale login URL and terminal QR code. Open it once in any browser to authorize the server node.
4. Run `rpchat-server pair` and pair desktop/phone. On first connect, each client shows a **Sign in to Tailscale** button to authorize its isolated app-local node once.

---

## Managing Tailnet Devices & Approvals

When the Tailnet Admin API (Mode 1 or Mode 2) is configured, you can manage tailnet devices directly from the server CLI or Desktop **Settings → Server**:

```bash
# Check server status, tailnet DNS name, and Tailnet API status
rpchat-server status

# Automatically enable MagicDNS and add tagOwners + ACL grants via Tailscale API
# (requires TS_API_KEY or an OAuth client with `policy_file` + `dns` write scopes)
rpchat-server tailscale provision

# List all devices in the tailnet with APPROVED / PENDING APPROVAL state
rpchat-server tailscale devices

# Approve a pending device manually (by device ID or hostname)
rpchat-server tailscale approve <device-id-or-hostname>

# Remove a device from the tailnet
rpchat-server tailscale delete <device-id-or-hostname>

# Revoke a paired RPChat client (also removes its matching tailnet node when API is configured)
rpchat-server revoke <client-device-id>

# Run a one-off script as a character, like the Sandbox tab (refused while the policy has allowSandbox: false)
rpchat-server sandbox <pack-id>/<character-id> --eval 'return await sdk.state.get("x")' [--input '<json>'] [--json]
rpchat-server sandbox <pack-id>/<character-id> --file script.ts
# ...or with the sandbox opened for that one run and the policy put back afterwards
rpchat-server sandbox <pack-id>/<character-id> --file script.ts --open-sandbox
nix run .#sandbox -- <pack-id>/<character-id> --file script.ts   # the same, from this repo
```
