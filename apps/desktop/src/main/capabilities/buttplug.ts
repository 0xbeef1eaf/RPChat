/**
 * A small client for the Buttplug JSON protocol, message version 3 — what Intiface Central and
 * Intiface Engine speak on their WebSocket server (default `ws://127.0.0.1:12345`). Only the part
 * `sdk.toys` needs: the handshake, the device list and its changes, scanning, `ScalarCmd`,
 * `StopDeviceCmd`, `StopAllDevices`, and `Ping` when the server asks for it.
 *
 * Every frame is a JSON array of messages; each message is an object with one key, the message
 * type, holding its fields. Client messages carry an `Id` (1..); the server answers with the same
 * `Id` (`Ok`, `ServerInfo`, `DeviceList` or `Error`). Server-initiated messages (`DeviceAdded`,
 * `DeviceRemoved`, `ScanningFinished`) carry `Id: 0`.
 */
import { WebSocket } from 'ws';

export const BUTTPLUG_MESSAGE_VERSION = 3;
export const BUTTPLUG_CLIENT_NAME = 'rpchat';
/** How long one request may wait for its answer. */
export const BUTTPLUG_REQUEST_TIMEOUT_MS = 5000;

/** The transport: a WebSocket, or a fake in tests. */
export interface ToySocket {
  send(text: string): void;
  close(): void;
  onOpen(listener: () => void): void;
  onMessage(listener: (text: string) => void): void;
  /** Called once, when the socket closed or failed (with an error for a failure). */
  onClose(listener: (reason: string) => void): void;
}

/** A `ws` WebSocket as a `ToySocket`. */
export function openWebSocket(url: string): ToySocket {
  const ws = new WebSocket(url, { handshakeTimeout: BUTTPLUG_REQUEST_TIMEOUT_MS });
  let closed = false;
  const closeListeners: Array<(reason: string) => void> = [];
  const fire = (reason: string): void => {
    if (closed) return;
    closed = true;
    for (const l of closeListeners) l(reason);
  };
  ws.on('error', (err) => fire(err.message || 'connection error'));
  ws.on('close', (code, reason) => fire(reason.toString() || `closed (${code})`));
  return {
    send: (text) => ws.send(text),
    close: () => {
      try {
        ws.close();
      } catch {
        ws.terminate();
      }
    },
    onOpen: (l) => ws.on('open', l),
    onMessage: (l) => ws.on('message', (data) => l(data.toString())),
    onClose: (l) => closeListeners.push(l),
  };
}

/** One actuator of a `ScalarCmd`-capable device. */
export interface ScalarActuator {
  /** Position in the device's `ScalarCmd` list; the `Index` a command addresses. */
  index: number;
  /** Buttplug actuator type: `Vibrate`, `Rotate`, `Oscillate`, `Constrict`, `Inflate`, `Position`. */
  actuatorType: string;
  stepCount?: number;
}

export interface ButtplugDevice {
  index: number;
  name: string;
  displayName?: string;
  scalars: ScalarActuator[];
  /** Lower-case feature names: the scalar actuator types plus `rotate` / `position` for RotateCmd / LinearCmd. */
  features: string[];
}

interface RawDevice {
  DeviceIndex?: unknown;
  DeviceName?: unknown;
  DeviceDisplayName?: unknown;
  DeviceMessages?: Record<string, unknown>;
}

/** Pure: a device from a `DeviceList` entry or a `DeviceAdded` message. */
export function parseDevice(raw: RawDevice): ButtplugDevice | undefined {
  if (typeof raw.DeviceIndex !== 'number' || typeof raw.DeviceName !== 'string') return undefined;
  const messages = raw.DeviceMessages && typeof raw.DeviceMessages === 'object' ? raw.DeviceMessages : {};
  const scalars: ScalarActuator[] = [];
  const scalarList = messages['ScalarCmd'];
  if (Array.isArray(scalarList)) {
    scalarList.forEach((entry: unknown, index) => {
      const e = entry as { ActuatorType?: unknown; StepCount?: unknown };
      if (typeof e?.ActuatorType !== 'string') return;
      scalars.push({ index, actuatorType: e.ActuatorType, ...(typeof e.StepCount === 'number' ? { stepCount: e.StepCount } : {}) });
    });
  }
  const features = new Set(scalars.map((s) => s.actuatorType.toLowerCase()));
  if (messages['RotateCmd']) features.add('rotate');
  if (messages['LinearCmd']) features.add('position');
  return {
    index: raw.DeviceIndex,
    name: raw.DeviceName,
    ...(typeof raw.DeviceDisplayName === 'string' && raw.DeviceDisplayName.length > 0 ? { displayName: raw.DeviceDisplayName } : {}),
    scalars,
    features: [...features],
  };
}

export class ButtplugError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
    this.name = 'ButtplugError';
  }
}

type Message = Record<string, Record<string, unknown>>;

export interface ButtplugClientEvents {
  onDeviceAdded?(device: ButtplugDevice): void;
  onDeviceRemoved?(index: number): void;
  /** The connection ended (server gone, network, or `close()`). Called once. */
  onClose?(reason: string): void;
}

/**
 * One connection to a Buttplug server. `connect()` opens the socket and runs the handshake; the
 * object is single-use: after it closes, make a new one.
 */
export class ButtplugClient {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (m: Message) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  private closedReason = '';
  readonly devices = new Map<number, ButtplugDevice>();
  serverName: string | null = null;
  /** Milliseconds within which the server wants a Ping (0 = no ping needed). */
  maxPingTime = 0;

  private constructor(
    private readonly socket: ToySocket,
    private readonly events: ButtplugClientEvents,
    private readonly requestTimeoutMs: number,
  ) {}

  /** Open the socket, say hello and fetch the device list. Rejects (and closes) when any of it fails. */
  static async connect(
    url: string,
    opts: { open?: (url: string) => ToySocket; events?: ButtplugClientEvents; timeoutMs?: number } = {},
  ): Promise<ButtplugClient> {
    const timeoutMs = opts.timeoutMs ?? BUTTPLUG_REQUEST_TIMEOUT_MS;
    const socket = (opts.open ?? openWebSocket)(url);
    const client = new ButtplugClient(socket, opts.events ?? {}, timeoutMs);
    socket.onMessage((text) => client.receive(text));
    const opened = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new ButtplugError(`no answer from ${url} within ${timeoutMs} ms`)), timeoutMs);
      socket.onOpen(() => {
        clearTimeout(timer);
        resolve();
      });
      socket.onClose((reason) => {
        clearTimeout(timer);
        reject(new ButtplugError(reason));
        client.handleClose(reason);
      });
    });
    try {
      await opened;
      const info = await client.request('RequestServerInfo', { ClientName: BUTTPLUG_CLIENT_NAME, MessageVersion: BUTTPLUG_MESSAGE_VERSION });
      const serverInfo = info['ServerInfo'];
      if (!serverInfo) throw new ButtplugError('the server did not answer RequestServerInfo with ServerInfo');
      client.serverName = typeof serverInfo['ServerName'] === 'string' ? serverInfo['ServerName'] : 'Buttplug server';
      client.maxPingTime = typeof serverInfo['MaxPingTime'] === 'number' && serverInfo['MaxPingTime'] > 0 ? serverInfo['MaxPingTime'] : 0;
      client.startPing();
      await client.refreshDevices();
      return client;
    } catch (err) {
      client.close();
      throw err instanceof ButtplugError ? err : new ButtplugError(err instanceof Error ? err.message : String(err));
    }
  }

  get connected(): boolean {
    return !this.closed;
  }

  /** Re-read the device list from the server. */
  async refreshDevices(): Promise<ButtplugDevice[]> {
    const reply = await this.request('RequestDeviceList', {});
    const list = reply['DeviceList']?.['Devices'];
    this.devices.clear();
    if (Array.isArray(list)) {
      for (const raw of list) {
        const device = parseDevice(raw as RawDevice);
        if (device) this.devices.set(device.index, device);
      }
    }
    return [...this.devices.values()];
  }

  startScanning(): Promise<void> {
    return this.request('StartScanning', {}).then(() => undefined);
  }

  stopScanning(): Promise<void> {
    return this.request('StopScanning', {}).then(() => undefined);
  }

  /** Set scalar actuators of one device (`Scalar` 0..1). */
  scalar(deviceIndex: number, scalars: Array<{ index: number; scalar: number; actuatorType: string }>): Promise<void> {
    return this.request('ScalarCmd', {
      DeviceIndex: deviceIndex,
      Scalars: scalars.map((s) => ({ Index: s.index, Scalar: Math.min(1, Math.max(0, s.scalar)), ActuatorType: s.actuatorType })),
    }).then(() => undefined);
  }

  stopDevice(deviceIndex: number): Promise<void> {
    return this.request('StopDeviceCmd', { DeviceIndex: deviceIndex }).then(() => undefined);
  }

  stopAll(): Promise<void> {
    return this.request('StopAllDevices', {}).then(() => undefined);
  }

  /** Close the connection. Pending requests fail; `onClose` runs once. */
  close(reason = 'closed'): void {
    if (this.closed) return;
    try {
      this.socket.close();
    } catch {
      // already gone
    }
    this.handleClose(reason);
  }

  private request(type: string, fields: Record<string, unknown>): Promise<Message> {
    if (this.closed) return Promise.reject(new ButtplugError(`not connected (${this.closedReason || 'closed'})`));
    const id = this.nextId++;
    return new Promise<Message>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ButtplugError(`${type} got no answer within ${this.requestTimeoutMs} ms`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify([{ [type]: { Id: id, ...fields } }]));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new ButtplugError(err instanceof Error ? err.message : String(err)));
      }
    });
  }

  private receive(text: string): void {
    let frame: unknown;
    try {
      frame = JSON.parse(text);
    } catch {
      return;
    }
    if (!Array.isArray(frame)) return;
    for (const entry of frame) {
      if (!entry || typeof entry !== 'object') continue;
      const [type] = Object.keys(entry as object);
      if (!type) continue;
      const body = (entry as Message)[type];
      if (!body || typeof body !== 'object') continue;
      const id = typeof body['Id'] === 'number' ? body['Id'] : 0;
      if (id !== 0) {
        const waiter = this.pending.get(id);
        if (!waiter) continue;
        this.pending.delete(id);
        clearTimeout(waiter.timer);
        if (type === 'Error') waiter.reject(new ButtplugError(typeof body['ErrorMessage'] === 'string' ? body['ErrorMessage'] : 'server error', typeof body['ErrorCode'] === 'number' ? body['ErrorCode'] : undefined));
        else waiter.resolve(entry as Message);
        continue;
      }
      if (type === 'DeviceAdded') {
        const device = parseDevice(body as RawDevice);
        if (device) {
          this.devices.set(device.index, device);
          this.events.onDeviceAdded?.(device);
        }
      } else if (type === 'DeviceRemoved' && typeof body['DeviceIndex'] === 'number') {
        this.devices.delete(body['DeviceIndex']);
        this.events.onDeviceRemoved?.(body['DeviceIndex']);
      }
      // ScanningFinished and unsolicited errors need nothing from us.
    }
  }

  private startPing(): void {
    if (this.maxPingTime <= 0) return;
    // Well inside the server's window: a missed ping makes the server stop every device and drop us.
    const every = Math.max(100, Math.floor(this.maxPingTime / 2));
    this.pingTimer = setInterval(() => {
      this.request('Ping', {}).catch(() => undefined);
    }, every);
  }

  private handleClose(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closedReason = reason;
    if (this.pingTimer) clearInterval(this.pingTimer);
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new ButtplugError(`connection closed (${reason})`));
    }
    this.pending.clear();
    this.devices.clear();
    this.events.onClose?.(reason);
  }
}
