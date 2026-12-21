#!/usr/bin/env node
/**
 * Standalone headless CLI for `@rp/server`.
 *
 * Subcommands:
 *   rpchat-server [run]   Start the headless server (default)
 *   rpchat-server pair    Ask a running server (e.g. systemd) for a fresh pairing code & render QR
 *   rpchat-server status  Show status, tailnet URL/login link, and connected clients of a running server
 *   rpchat-server revoke <deviceId>  Revoke a paired client on the running server
 *   rpchat-server sessions [list | messages <id> | edit-message <id> <msgId> <text>]  Read sessions, fix a message
 *   rpchat-server systemd [--user | --system]  Print a ready-to-install systemd service unit
 */
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CompanionPairing, ConnectedClientInfo, ServerUpdateStatus, TailnetAdminStatus, TailnetDeviceInfo, VideoGenSettings } from '@rp/shared';
import { sendControlRequest } from './control.js';
import { renderTerminalQr } from './qr.js';
import { createServer } from './server.js';
import { runSetupWizard } from './setup-wizard.js';
import { findTsnetBinary, formatTailscaleSetupGuide, type TailnetStatus } from './tailnet.js';
import { UPDATE_RESTART_EXIT_CODE } from './updates.js';
import { runSandboxCommand } from './sandbox-command.js';
import { runSessionsCommand } from './sessions-command.js';

interface ParsedArgs {
  subcommand: 'run' | 'init' | 'pair' | 'status' | 'revoke' | 'admin' | 'systemd' | 'tailscale' | 'update' | 'sandbox' | 'videos' | 'sessions' | 'help';
  positional: string[];
  host: string;
  port: number;
  dataDir: string;
  envFile?: string;
  serverName: string;
  advertiseUrls: string[];
  certFile?: string;
  keyFile?: string;
  behindProxy: boolean;
  tailnet: boolean;
  tailnetHostname?: string;
  tailnetControlUrl?: string;
  tailnetAuthKey?: string;
  printPair: boolean;
  grantAdmin: boolean;
  jsonOnly: boolean;
  noQr: boolean;
  systemdUser: boolean;
  serverOnly: boolean;
  clientsOnly: boolean;
  /** `sandbox`: the script's file, its code, its `input` (JSON) and how long to wait. */
  file?: string;
  evalCode?: string;
  inputJson?: string;
  timeoutSec?: number;
  openSandbox: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
  let subcommand: ParsedArgs['subcommand'] = 'run';
  let idx = 0;
  const first = argv[0];
  if (
    first === 'run' ||
    first === 'pair' ||
    first === 'status' ||
    first === 'revoke' ||
    first === 'admin' ||
    first === 'systemd' ||
    first === 'tailscale' ||
    first === 'update' ||
    first === 'sandbox' ||
    first === 'videos' ||
    first === 'sessions'
  ) {
    subcommand = first;
    idx = 1;
  } else if (first === 'init' || first === 'setup') {
    subcommand = 'init';
    idx = 1;
  } else if (first === '--help' || first === '-h' || first === 'help') {
    subcommand = 'help';
    idx = 1;
  }

  let host = process.env.RP_SERVER_HOST ?? '127.0.0.1';
  let port = Number(process.env.RP_SERVER_PORT ?? '47841');
  let dataDir = process.env.RP_SERVER_DATA ?? path.join(os.homedir(), '.local', 'share', 'rpchat-server');
  let envFile: string | undefined;
  let serverName = process.env.RP_SERVER_NAME ?? os.hostname() ?? 'rpchat-server';
  const advertiseUrls: string[] = [];
  let certFile = process.env.RP_TLS_CERT;
  let keyFile = process.env.RP_TLS_KEY;
  let behindProxy = process.env.RP_BEHIND_PROXY === '1';
  // App-local userspace Tailnet is enabled by default; opt out with RP_TAILNET=0 or --no-tailnet.
  let tailnet = process.env.RP_TAILNET !== '0' && process.env.RP_TAILNET !== 'false';
  let tailnetHostname = process.env.RP_TAILNET_HOSTNAME;
  let tailnetControlUrl = process.env.TS_CONTROL_URL;
  let tailnetAuthKey = process.env.TS_AUTHKEY;
  let printPair = process.env.RP_SERVER_PAIR === '1';
  let grantAdmin = false;
  let jsonOnly = false;
  let noQr = false;
  let systemdUser = false;
  let serverOnly = false;
  let clientsOnly = false;
  const positional: string[] = [];
  let file: string | undefined;
  let evalCode: string | undefined;
  let inputJson: string | undefined;
  let timeoutSec: number | undefined;
  let openSandbox = false;

  for (let i = idx; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--host' && argv[i + 1]) host = argv[++i]!;
    else if (a === '--port' && argv[i + 1]) port = Number(argv[++i]!);
    else if (a === '--data' && argv[i + 1]) dataDir = path.resolve(argv[++i]!);
    else if (a === '--env' && argv[i + 1]) envFile = path.resolve(argv[++i]!);
    else if (a === '--name' && argv[i + 1]) serverName = argv[++i]!;
    else if (a === '--advertise' && argv[i + 1]) advertiseUrls.push(argv[++i]!);
    else if (a === '--tls-cert' && argv[i + 1]) certFile = path.resolve(argv[++i]!);
    else if (a === '--tls-key' && argv[i + 1]) keyFile = path.resolve(argv[++i]!);
    else if (a === '--behind-proxy') behindProxy = true;
    else if (a === '--tailnet') tailnet = true;
    else if (a === '--no-tailnet') tailnet = false;
    else if (a === '--tailnet-hostname' && argv[i + 1]) {
      tailnet = true;
      tailnetHostname = argv[++i]!;
    } else if (a === '--tailnet-control-url' && argv[i + 1]) {
      tailnet = true;
      tailnetControlUrl = argv[++i]!;
    } else if (a === '--tailnet-auth-key' && argv[i + 1]) {
      tailnet = true;
      tailnetAuthKey = argv[++i]!;
    } else if (a === '--pair') printPair = true;
    else if (a === '--admin') grantAdmin = true;
    else if (a === '--json') jsonOnly = true;
    else if (a === '--no-qr') noQr = true;
    else if (a === '--user') systemdUser = true;
    else if (a === '--system') systemdUser = false;
    else if (a === '--server-only') serverOnly = true;
    else if (a === '--clients-only') clientsOnly = true;
    else if (a === '--file' && argv[i + 1]) file = argv[++i]!;
    else if (a === '--eval' && argv[i + 1] !== undefined) evalCode = argv[++i]!;
    else if (a === '--input' && argv[i + 1] !== undefined) inputJson = argv[++i]!;
    else if (a === '--timeout' && argv[i + 1]) timeoutSec = Number(argv[++i]!);
    else if (a === '--open-sandbox') openSandbox = true;
    else if (a === '--help' || a === '-h') subcommand = 'help';
    else positional.push(a);
  }

  return {
    subcommand,
    positional,
    host,
    port: Number.isFinite(port) ? port : 47841,
    dataDir,
    ...(envFile ? { envFile } : {}),
    serverName,
    advertiseUrls,
    ...(certFile ? { certFile } : {}),
    ...(keyFile ? { keyFile } : {}),
    behindProxy,
    tailnet,
    ...(tailnetHostname ? { tailnetHostname } : {}),
    ...(tailnetControlUrl ? { tailnetControlUrl } : {}),
    ...(tailnetAuthKey ? { tailnetAuthKey } : {}),
    printPair,
    grantAdmin,
    jsonOnly,
    noQr,
    systemdUser,
    serverOnly,
    ...(file !== undefined ? { file } : {}),
    ...(evalCode !== undefined ? { evalCode } : {}),
    ...(inputJson !== undefined ? { inputJson } : {}),
    ...(timeoutSec !== undefined && Number.isFinite(timeoutSec) && timeoutSec > 0 ? { timeoutSec } : {}),
    openSandbox,
    clientsOnly,
  };
}

function printPairingOutput(pairing: CompanionPairing, opts: { jsonOnly?: boolean; noQr?: boolean } = {}): void {
  if (opts.jsonOnly) {
    console.log(pairing.qr);
    return;
  }
  let hasPreAuthKey = false;
  try {
    const parsed = JSON.parse(pairing.qr) as { tailnetAuthKey?: string };
    hasPreAuthKey = Boolean(parsed.tailnetAuthKey);
  } catch {
    /* ignore */
  }
  console.log('');
  console.log(`Scan this QR code with the RPChat companion app (expires ${pairing.expiresAt}):`);
  if (hasPreAuthKey) {
    console.log('Pre-authorized single-use Tailnet auth key embedded (no Tailscale sign-in or approval required).');
  }
  console.log('');
  if (!opts.noQr) {
    console.log(renderTerminalQr(pairing.qr));
    console.log('');
  }
  console.log('Or paste this JSON invite into Desktop Settings -> Server:');
  console.log(pairing.qr);
  console.log('');
}

function renderSystemdUnit(args: ParsedArgs): string {
  const cliJs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'cli.js');
  const nodeBin = process.execPath;
  const execArgs = [
    nodeBin,
    cliJs,
    '--host',
    args.host,
    '--port',
    String(args.port),
    '--data',
    args.systemdUser ? '%h/.local/share/rpchat-server' : '/var/lib/rpchat-server',
    ...(!args.tailnet ? ['--no-tailnet'] : []),
    ...(args.tailnetHostname ? ['--tailnet-hostname', args.tailnetHostname] : []),
  ].join(' ');

  if (args.systemdUser) {
    return `[Unit]
Description=RPChat Headless Server (user)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=-%h/.config/rpchat-server/env
ExecStart=${execArgs}
Restart=always
RestartSec=3
NoNewPrivileges=true

[Install]
WantedBy=default.target
`;
  }

  return `[Unit]
Description=RPChat Headless Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=rpchat
Group=rpchat
StateDirectory=rpchat-server
StateDirectoryMode=0700
EnvironmentFile=-/etc/rpchat-server/env
ExecStart=${execArgs}
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/rpchat-server

[Install]
WantedBy=multi-user.target
`;
}

function printHelp(): void {
  console.log(`rpchat-server — headless authoritative server for RPChat

Usage:
  rpchat-server init [--env <file>]    Interactive first-time Tailscale & server setup walkthrough
  rpchat-server [run] [options]        Start the server (app-local Tailnet enabled by default)
  rpchat-server pair [--admin] [--data <dir>]  Show a scannable pairing QR code (--admin grants desktop admin)
  rpchat-server status [--data <dir>]          Show server, tailnet, and connected client status
  rpchat-server admin list                     List paired clients and their admin status
  rpchat-server admin grant <deviceId>         Grant server admin permissions to a paired client
  rpchat-server admin revoke <deviceId>        Revoke server admin permissions from a paired client
  rpchat-server tailscale              Show step-by-step Tailscale network & API setup instructions
  rpchat-server tailscale provision    Auto-configure MagicDNS, tagOwners, and ACLs via Tailscale API
  rpchat-server tailscale devices      List devices in the server-owned tailnet (via Tailnet API)
  rpchat-server tailscale approve <id> Approve a pending tailnet node (by device ID or hostname)
  rpchat-server tailscale delete <id>  Remove a node from the tailnet (by device ID or hostname)
  rpchat-server update [status|check|apply]  Check or apply updates across server and connected clients
  rpchat-server revoke <id>            Revoke a paired client on the running server
  rpchat-server systemd [--user]       Print a systemd service unit file

Options:
  --host <addr>                 Bind host (default 127.0.0.1)
  --port <port>                 Bind port (default 47841)
  --data <dir>                  Data directory (default ~/.local/share/rpchat-server)
  --name <label>                Server display name (default hostname)
  --advertise <wss://...>       Extra advertised WebSocket URL (repeatable)
  --tls-cert <file>             Custom TLS certificate PEM
  --tls-key <file>              Custom TLS private key PEM
  --behind-proxy                Disable server TLS (only when behind a TLS reverse proxy)
  --no-tailnet                  Disable the default app-local userspace Tailnet (tsnet) listener
  --tailnet-hostname <name>     Tailnet node hostname (default server name)
  --tailnet-control-url <url>   Custom Tailscale/Headscale control plane URL
  --tailnet-auth-key <key>      Pre-auth key (or set TS_AUTHKEY)
  --pair                        Print a pairing QR code on startup
  --json                        Print raw JSON invite only (for scripts)

Sandbox (runs on the running server, like the Sandbox tab; refused while the policy closes it):
  rpchat-server sandbox <pack-id>/<character-id> [--file <script.ts> | --eval '<code>'] [--input '<json>'] [--json] [--timeout <s>]
                                The script is the body of an async function with sdk, lib, input and
                                console in scope; without --file or --eval it is read from stdin.
                                Prints console output and the return value as JSON; exit 1 on error.
                                --open-sandbox: allow it for this run even while the policy has
                                allowSandbox: false; the policy file is put back afterwards.
  --no-qr                       Omit ASCII/Unicode QR art

Sessions (on the running server; the server host counts as admin):
  rpchat-server sessions list [--json]          Every session: id, character, message count, title
  rpchat-server sessions messages <sessionId> [--json]
                                Every message of a session with its id, time and role
  rpchat-server sessions edit-message <sessionId> <messageId> <text>
  rpchat-server sessions edit-message <sessionId> <messageId> --file <path | ->
                                Replace a message's text (id, role, time and the rest stay);
                                connected clients update live. --file - reads stdin.

Video limits (Settings → Images → Videos, on the running server):
  rpchat-server videos [status | unlimited | limited] [--json]
                                unlimited: no daily limit on clips (a budget's own perDay still
                                applies); limited: the daily counts apply again.
`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.subcommand === 'help') {
    printHelp();
    return;
  }

  if (args.subcommand === 'init') {
    await runSetupWizard({
      ...(args.envFile ? { envFile: args.envFile } : {}),
      dataDir: args.dataDir,
      defaultServerName: args.serverName,
      defaultPort: args.port,
    });
    return;
  }

  if (args.subcommand === 'tailscale') {
    const action = args.positional[0];
    if (!action || action === 'setup' || action === 'help') {
      console.log(formatTailscaleSetupGuide({ dataDir: args.dataDir }));
      return;
    }
    if (action === 'provision') {
      const res = await sendControlRequest<{
        magicDns: string;
        acl: string;
        tagsConfigured: string[];
        notes: string[];
      }>(args.dataDir, { cmd: 'tailnet:provision', args: { port: args.port } });
      if (args.jsonOnly) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      console.log(`MagicDNS: ${res.magicDns}`);
      console.log(`ACL/tags: ${res.acl} (${res.tagsConfigured.join(', ')})`);
      for (const note of res.notes) console.log(`  - ${note}`);
      return;
    }
    if (action === 'devices' || action === 'list') {
      const devices = await sendControlRequest<TailnetDeviceInfo[]>(args.dataDir, { cmd: 'tailnet:devices' });
      if (args.jsonOnly) {
        console.log(JSON.stringify(devices, null, 2));
        return;
      }
      if (devices.length === 0) {
        console.log('No tailnet devices reported.');
        return;
      }
      console.log(`Tailnet devices (${devices.length}):`);
      for (const d of devices) {
        const auth = d.authorized ? 'APPROVED' : 'PENDING APPROVAL';
        const ips = d.addresses.join(', ');
        const tags = d.tags.length > 0 ? ` [${d.tags.join(', ')}]` : '';
        console.log(`  - ${d.hostname || d.name} (${d.id})  ${auth}${ips ? `  ${ips}` : ''}${tags}`);
      }
      return;
    }
    if (action === 'approve') {
      const target = args.positional[1];
      if (!target) {
        console.error('Usage: rpchat-server tailscale approve <id-or-hostname> [--data <dir>]');
        process.exit(2);
      }
      const dev = await sendControlRequest<TailnetDeviceInfo>(args.dataDir, { cmd: 'tailnet:approve', args: { id: target } });
      console.log(`Approved tailnet device "${dev.hostname || dev.name}" (${dev.id}).`);
      return;
    }
    if (action === 'delete' || action === 'remove') {
      const target = args.positional[1];
      if (!target) {
        console.error('Usage: rpchat-server tailscale delete <id-or-hostname> [--data <dir>]');
        process.exit(2);
      }
      const res = await sendControlRequest<{ deleted: boolean; id?: string; hostname?: string }>(args.dataDir, {
        cmd: 'tailnet:delete',
        args: { id: target },
      });
      console.log(res.deleted ? `Deleted tailnet device "${res.hostname ?? target}" (${res.id ?? ''}).` : `Tailnet device "${target}" not found.`);
      return;
    }
    console.error(`Unknown tailscale subcommand "${action}". Expected: devices, approve <id>, delete <id>, or setup.`);
    process.exit(2);
  }

  if (args.subcommand === 'systemd') {
    process.stdout.write(renderSystemdUnit(args));
    return;
  }

  if (args.subcommand === 'pair') {
    const pairing = await sendControlRequest<CompanionPairing>(args.dataDir, {
      cmd: 'pair',
      ...(args.grantAdmin ? { args: { grantAdmin: true } } : {}),
    });
    if (args.grantAdmin && !args.jsonOnly) {
      console.log('NOTE: This single-use pairing code grants SERVER ADMIN permissions to a paired desktop client.\n');
    }
    printPairingOutput(pairing, { jsonOnly: args.jsonOnly, noQr: args.noQr });
    return;
  }

  if (args.subcommand === 'admin') {
    const action = (args.positional[0] ?? 'list').toLowerCase();
    if (action === 'list') {
      const clients = await sendControlRequest<ConnectedClientInfo[]>(args.dataDir, { cmd: 'clients' });
      if (args.jsonOnly) {
        console.log(JSON.stringify(clients, null, 2));
        return;
      }
      if (clients.length === 0) {
        console.log('No paired clients.');
        return;
      }
      for (const c of clients) {
        console.log(
          `  - ${c.name} [${c.clientKind}/${c.platform}] (${c.deviceId}) ${c.isAdmin ? '[ADMIN]' : '[standard]'} ${c.online ? 'ONLINE' : 'offline'}`,
        );
      }
      return;
    }
    if (action === 'grant' || action === 'revoke') {
      const deviceId = args.positional[1];
      if (!deviceId) {
        console.error(`Usage: rpchat-server admin ${action} <deviceId> [--data <dir>]`);
        process.exit(2);
      }
      const isAdmin = action === 'grant';
      const res = await sendControlRequest<{ updated: boolean }>(args.dataDir, {
        cmd: 'admin:set',
        args: { deviceId, isAdmin },
      });
      if (!res.updated) {
        console.error(`Client "${deviceId}" not found.`);
        process.exit(1);
      }
      console.log(isAdmin ? `Granted server admin permissions to "${deviceId}".` : `Revoked server admin permissions from "${deviceId}".`);
      return;
    }
    console.error('Usage: rpchat-server admin [list | grant <deviceId> | revoke <deviceId>] [--data <dir>]');
    process.exit(2);
  }

  if (args.subcommand === 'status') {
    const st = await sendControlRequest<{
      serverName: string;
      dataDir: string;
      wsUrl: string;
      endpoints: string[];
      tlsFingerprint: string | null;
      tailnet: TailnetStatus;
      tailnetAdmin?: TailnetAdminStatus;
      clients: ConnectedClientInfo[];
    }>(args.dataDir, { cmd: 'status' });
    if (args.jsonOnly) {
      console.log(JSON.stringify(st, null, 2));
      return;
    }
    console.log(`Server:          ${st.serverName}`);
    console.log(`Data dir:        ${st.dataDir}`);
    console.log(`Local endpoint:  ${st.wsUrl}`);
    console.log(`Advertised URLs: ${st.endpoints.join(', ')}`);
    if (st.tlsFingerprint) console.log(`TLS SHA-256:     ${st.tlsFingerprint}`);
    console.log(`Tailnet:         ${st.tailnet.enabled ? st.tailnet.state : 'disabled'}${st.tailnet.dnsName ? ` (${st.tailnet.dnsName})` : ''}`);
    if (st.tailnetAdmin) {
      console.log(
        `Tailnet API:     ${st.tailnetAdmin.configured ? `${st.tailnetAdmin.provider} (auto-approval & pre-auth keys active)` : 'not configured (manual browser login)'}`,
      );
    }
    if (st.tailnet.authUrl) {
      console.log('');
      console.log(formatTailscaleSetupGuide({ authUrl: st.tailnet.authUrl, dataDir: st.dataDir }));
      if (!args.noQr) console.log(`\n${renderTerminalQr(st.tailnet.authUrl)}\n`);
    } else if (st.tailnet.error) {
      console.log(`Tailnet error:   ${st.tailnet.error}`);
    }
    console.log(`Clients (${st.clients.length}):`);
    for (const c of st.clients) {
      console.log(`  - ${c.name} [${c.clientKind}/${c.platform}] (${c.deviceId}) ${c.isAdmin ? '[ADMIN] ' : ''}${c.online ? 'ONLINE' : 'offline'}`);
    }
    return;
  }

  if (args.subcommand === 'sandbox') {
    process.exitCode = await runSandboxCommand({
      dataDir: args.dataDir,
      positional: args.positional,
      json: args.jsonOnly,
      openSandbox: args.openSandbox,
      ...(args.file !== undefined ? { file: args.file } : {}),
      ...(args.evalCode !== undefined ? { evalCode: args.evalCode } : {}),
      ...(args.inputJson !== undefined ? { inputJson: args.inputJson } : {}),
      ...(args.timeoutSec !== undefined ? { timeoutSec: args.timeoutSec } : {}),
    });
    return;
  }

  if (args.subcommand === 'sessions') {
    process.exitCode = await runSessionsCommand({
      dataDir: args.dataDir,
      positional: args.positional,
      json: args.jsonOnly,
      ...(args.file !== undefined ? { file: args.file } : {}),
    });
    return;
  }

  if (args.subcommand === 'videos') {
    const action = (args.positional[0] ?? 'status').toLowerCase();
    if (action !== 'status' && action !== 'unlimited' && action !== 'limited') {
      console.error('Usage: rpchat-server videos [status | unlimited | limited] [--json] [--data <dir>]');
      process.exit(2);
    }
    const v =
      action === 'status'
        ? await sendControlRequest<VideoGenSettings>(args.dataDir, { cmd: 'videos:get' })
        : await sendControlRequest<VideoGenSettings>(args.dataDir, { cmd: 'videos:set', args: { unlimited: action === 'unlimited' } });
    if (args.jsonOnly) {
      console.log(JSON.stringify(v, null, 2));
      return;
    }
    console.log(`Daily limit:     ${v.unlimited ? 'none (unlimited)' : `${v.dailyLimit} clips per character, ${v.budgetMaxPerDay} per budget`}`);
    console.log(`Clip timeout:    ${v.timeoutMinutes} min`);
    return;
  }

  if (args.subcommand === 'update') {
    const action = (args.positional[0] ?? 'status').toLowerCase();
    const printUpdateStatus = (st: ServerUpdateStatus): void => {
      if (args.jsonOnly) {
        console.log(JSON.stringify(st, null, 2));
        return;
      }
      console.log(`Server version:  ${st.currentVersion}`);
      console.log(`Update state:    ${st.state}${st.latestVersion ? ` (latest: ${st.latestVersion})` : ''}`);
      console.log(`Apply schedule:  ${st.applyMode}${st.applyMode === 'window' ? ` (${st.windowStart}–${st.windowEnd})` : ''}`);
      console.log(`Targets:         server=${st.updateServer ? (st.canSelfUpdate ? 'on' : 'unsupported') : 'off'}, clients=${st.updateClients ? 'on' : 'off'}`);
      if (st.approvedVersion) console.log(`Approved:        v${st.approvedVersion}${st.lastAppliedAt ? ` (${st.lastAppliedAt})` : ''}`);
      if (st.serverAsset) console.log(`Server bundle:   ${st.serverAsset.name}`);
      if (st.apkAsset) console.log(`Android APK:     ${st.apkAsset.name}`);
      if (st.reason) console.log(`Note:            ${st.reason}`);
      if (st.error) console.log(`Error:           ${st.error}`);
      if (st.clients && st.clients.length > 0) {
        console.log(`Clients (${st.clients.length}):`);
        for (const c of st.clients) {
          console.log(`  - ${c.name} [${c.clientKind}/${c.platform}] v${c.appVersion ?? '?'} ${c.online ? 'ONLINE' : 'offline'}`);
        }
      }
    };

    if (action === 'status') {
      const st = await sendControlRequest<ServerUpdateStatus>(args.dataDir, { cmd: 'update:status' }, 15_000);
      printUpdateStatus(st);
      return;
    }
    if (action === 'check') {
      const st = await sendControlRequest<ServerUpdateStatus>(args.dataDir, { cmd: 'update:check' }, 30_000);
      printUpdateStatus(st);
      return;
    }
    if (action === 'apply') {
      const applyArgs: Record<string, unknown> = {};
      if (args.serverOnly) {
        applyArgs.server = true;
        applyArgs.clients = false;
      } else if (args.clientsOnly) {
        applyArgs.server = false;
        applyArgs.clients = true;
      }
      const st = await sendControlRequest<ServerUpdateStatus>(args.dataDir, { cmd: 'update:apply', args: applyArgs }, 180_000);
      printUpdateStatus(st);
      return;
    }
    console.error('Usage: rpchat-server update [status|check|apply] [--server-only|--clients-only] [--data <dir>]');
    process.exit(2);
  }

  if (args.subcommand === 'revoke') {
    const deviceId = args.positional[0];
    if (!deviceId) {
      console.error('Usage: rpchat-server revoke <deviceId> [--data <dir>]');
      process.exit(2);
    }
    const res = await sendControlRequest<{ revoked: boolean }>(args.dataDir, { cmd: 'revoke', args: { deviceId } });
    console.log(res.revoked ? `Revoked client "${deviceId}".` : `Client "${deviceId}" not found.`);
    return;
  }

  // Default: `run`
  const tlsOption = args.behindProxy ? false : args.certFile && args.keyFile ? { certFile: args.certFile, keyFile: args.keyFile } : true;
  let tailnetOption:
    | false
    | { hostname?: string; controlUrl?: string; authKey?: string } = false;
  if (args.tailnet) {
    if (findTsnetBinary()) {
      tailnetOption = {
        ...(args.tailnetHostname ? { hostname: args.tailnetHostname } : {}),
        ...(args.tailnetControlUrl ? { controlUrl: args.tailnetControlUrl } : {}),
        ...(args.tailnetAuthKey ? { authKey: args.tailnetAuthKey } : {}),
      };
    } else {
      console.warn(
        '[rpchat-server] App-local Tailnet is enabled by default, but the `rp-tsnet` binary was not found.\n' +
          '  Build it with `pnpm build:tsnet` (requires Go 1.22+) or pass `--no-tailnet` to suppress this warning.\n' +
          '  Continuing with local TLS listener only.',
      );
    }
  }

  let serverRef: Awaited<ReturnType<typeof createServer>> | undefined;
  const server = await createServer({
    host: args.host,
    port: args.port,
    dataDir: args.dataDir,
    serverName: args.serverName,
    tls: tlsOption,
    tailnet: tailnetOption,
    // The server's own speech (rp-speech) is on when its binary is found; RP_SPEECH=0 turns it off.
    ...(process.env.RP_SPEECH === '0' || process.env.RP_SPEECH === 'false' ? { speech: false as const } : {}),
    ...(args.advertiseUrls.length > 0 ? { advertiseUrls: args.advertiseUrls } : {}),
    updates: {
      onRestart: async (newVersion) => {
        console.info(`[rpchat-server] updated to v${newVersion}; exiting for systemd restart...`);
        setTimeout(() => {
          void (async () => {
            await stopWithin(serverRef, STOP_DEADLINE_MS);
            process.exit(UPDATE_RESTART_EXIT_CODE);
          })();
        }, 1_500);
      },
    },
  });
  serverRef = server;

  console.info(`[rpchat-server] ready at ${server.wsUrl}`);
  console.info(`[rpchat-server] data directory: ${server.dataDir}`);
  if (server.tlsFingerprint) {
    console.info(`[rpchat-server] TLS SHA-256 fingerprint: ${server.tlsFingerprint}`);
  }
  console.info(`[rpchat-server] run \`rpchat-server pair --data ${server.dataDir}\` anytime to show a pairing QR code.`);
  console.info('[rpchat-server] run `rpchat-server tailscale` for Tailscale network setup instructions.');

  if (args.printPair) {
    printPairingOutput(await server.createPairingInvite({ grantAdmin: args.grantAdmin }), { jsonOnly: args.jsonOnly, noQr: args.noQr });
  }

  const shutdown = async (signal: string) => {
    console.info(`[rpchat-server] received ${signal}, shutting down...`);
    await stopWithin(server, STOP_DEADLINE_MS);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

/** How long a shutdown may take before the process exits anyway (systemd's own limit is 90 s). */
const STOP_DEADLINE_MS = 15_000;

/**
 * `server.stop()`, but never longer than `ms`: a stop that hangs (a reply still being written,
 * a handler parked in a host call) must not leave a process that has closed its gateway yet keeps
 * running. After a self-update that is an old server nobody can reach.
 */
async function stopWithin(server: { stop(): Promise<void> } | undefined, ms: number): Promise<void> {
  if (!server) return;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), ms);
  });
  try {
    const outcome = await Promise.race([server.stop().then(() => 'done' as const), late]);
    if (outcome === 'late') console.warn(`[rpchat-server] shutdown did not finish within ${ms / 1000} s; exiting anyway`);
  } catch (err) {
    console.warn('[rpchat-server] shutdown failed; exiting anyway:', (err as Error).message);
  } finally {
    clearTimeout(timer);
  }
}

main().catch((err) => {
  console.error('[rpchat-server] error:', (err as Error).message);
  process.exit(1);
});
