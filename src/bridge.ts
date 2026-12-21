/**
 * MQTT side: follows every Zigbee2MQTT instance on the broker, keeps the
 * device list per network, turns device state into Signal K deltas and
 * Signal K PUTs into Zigbee2MQTT `/set` requests.
 */

import { randomBytes } from "node:crypto";
import mqtt from "mqtt";
import type { ActionResult } from "@signalk/server-api";
import { PLUGIN_ID, type DeviceOverride } from "./config.js";
import { deviceImageUrls } from "./images.js";
import { redactUrl } from "./stack.js";
import {
  deviceMappings,
  devicePath,
  type PathMapping,
  type PathMeta,
  type Z2mDevice,
} from "./exposes.js";

/** Where the web app reaches the plugin's API. */
const API_BASE = `/plugins/${PLUGIN_ID}/api`;

export interface BridgeApp {
  debug(msg: string): void;
  error(msg: string): void;
  handleMessage(id: string, delta: object): void;
  registerPutHandler(
    context: string,
    path: string,
    callback: (
      context: string,
      path: string,
      value: unknown,
      callback: (result: ActionResult) => void,
    ) => ActionResult,
  ): void;
}

/** The slice of an MQTT.js client the bridge uses. */
export interface MqttClientLike {
  on(event: "connect", listener: () => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(
    event: "message",
    listener: (
      topic: string,
      payload: Buffer,
      packet?: { retain?: boolean },
    ) => void,
  ): unknown;
  subscribe(
    topic: string | string[],
    callback?: (err?: Error | null) => void,
  ): unknown;
  publish(
    topic: string,
    message: string,
    opts: { qos: 0 | 1 },
    callback?: (err?: Error) => void,
  ): unknown;
  end(force?: boolean, callback?: () => void): unknown;
}

export type MqttConnect = (url: string, opts: object) => MqttClientLike;

export interface BridgeNetwork {
  id: string;
  baseTopic: string;
}

export interface BridgeOptions {
  url: string;
  networks: BridgeNetwork[];
  pathTemplate: string;
  overrides: DeviceOverride[];
  connect?: MqttConnect;
  /** Called whenever the reportable state changes. */
  onChange?: () => void;
  /** How long to wait for Zigbee2MQTT to answer a bridge request. */
  requestTimeoutMs?: number;
  /**
   * Whether the plugin runs this Zigbee2MQTT. Only then does it restart
   * Zigbee2MQTT on its own; a Zigbee2MQTT run elsewhere may serve others.
   */
  managed?: boolean;
  /**
   * Keeps the paths given a value list across plugin restarts: Signal K
   * keeps a list until it restarts itself, so one a path lost while the
   * plugin was down must still be cleared.
   */
  enumPaths?: PathListStore;
}

export interface PathListStore {
  load(): string[];
  save(paths: readonly string[]): void;
}

/** A refused request, with the HTTP status that describes it. */
export class BridgeRequestError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "BridgeRequestError";
  }
}

/**
 * A firmware update Zigbee2MQTT has for a device, from the `update` block
 * in the device's state. Only pending ones are kept: available, scheduled
 * or in progress.
 */
export interface FirmwareUpdate {
  state: "available" | "scheduled" | "updating";
  installedVersion?: number;
  latestVersion?: number;
  releaseNotes?: string;
  /** Percent done, while updating. */
  progress?: number;
}

export interface DeviceStatus {
  ieeeAddress: string;
  friendlyName: string;
  model?: string;
  vendor?: string;
  description?: string;
  /** Where the web app finds the device's picture, best first. */
  images: string[];
  basePath: string;
  enabled: boolean;
  paths: { path: string; writable: boolean; units?: string }[];
  firmwareUpdate?: FirmwareUpdate;
}

export interface NetworkStatus {
  id: string;
  baseTopic: string;
  /** Zigbee2MQTT's own bridge/state; undefined until it reported once. */
  online: boolean | undefined;
  /**
   * When Zigbee2MQTT went offline, as an ISO time; undefined while it is
   * online or when the bridge did not see it go (a retained offline state).
   */
  offlineSince: string | undefined;
  /** How often Zigbee2MQTT came back online in the last ten minutes. */
  recentRestarts: number;
  /** How often Zigbee2MQTT lost its coordinator in the last ten minutes. */
  recentAdapterDisconnects: number;
  /**
   * The error Zigbee2MQTT logged in the seconds before it last went offline,
   * with its ISO time; undefined when it logged none or the bridge did not
   * see it go.
   */
  offlineReason: { message: string; at: string } | undefined;
  /** Seconds until pairing closes; undefined while it is closed. */
  pairingSeconds: number | undefined;
  devices: DeviceStatus[];
}

interface DeviceEntry {
  device: Z2mDevice;
  basePath: string;
  enabled: boolean;
  mappings: PathMapping[];
}

interface NetworkState extends BridgeNetwork {
  online: boolean | undefined;
  /** When bridge/state turned offline (ms since the epoch). */
  offlineSince: number | undefined;
  /**
   * When bridge/state turned online again after going offline while the
   * bridge watched, last ten minutes, on the monotonic clock.
   */
  restarts: number[];
  /** When Zigbee2MQTT logged losing its adapter, as above. */
  adapterDisconnects: number[];
  /** Zigbee2MQTT's last error from bridge/logging; `tick` is monotonic. */
  lastError: { message: string; at: number; tick: number } | undefined;
  /** See `NetworkStatus.offlineReason`; `at` in ms since the epoch. */
  offlineReason: { message: string; at: number } | undefined;
  /** Keyed by friendly name, which is what state topics carry. */
  devices: Map<string, DeviceEntry>;
  /**
   * Device state that arrived before the device list, by friendly name.
   * Retained messages come in topic order after subscribing, so a sensor's
   * last state can beat bridge/devices.
   */
  earlyState: Map<string, ReportedState>;
  /** Whether the retain, last_seen and availability options were checked. */
  optionsRequested: boolean;
  /** When pairing closes (ms since the epoch), from bridge/info. */
  pairingEnd: number | undefined;
  /**
   * Friendly names Zigbee2MQTT's availability check reports offline. Kept
   * apart from the device entries, which every bridge/devices rebuilds.
   */
  offline: Set<string>;
  /**
   * The latest state of an offline device, by friendly name, held until
   * availability says it is back: a device that returned while MQTT was
   * down can have its new state replayed before its `online`.
   */
  held: Map<string, ReportedState>;
  /** The newest last_seen of each device so far (ms since the epoch). */
  lastSeen: Map<string, number>;
  /** Pending firmware updates, by friendly name. */
  firmware: Map<string, FirmwareUpdate>;
  /** Whether Zigbee2MQTT still has to restart for availability to start. */
  restart: "none" | "needed" | "requested";
  /** Timed retries of that restart so far; see `retryRestartLater`. */
  restartTries: number;
  /** The pending timed retry of that restart. */
  restartTimer: ReturnType<typeof setTimeout> | undefined;
  /** Whether this Zigbee2MQTT's bridge/info carries restart_required. */
  restartRequiredKnown: boolean;
  /**
   * After an MQTT gap, until the next device list: the list the bridge has
   * may give a name to a device that no longer has it.
   */
  awaitingList: boolean;
  /** Names whose offline mark or held state came after that gap. */
  afterGap: Set<string>;
  /**
   * Names whose firmware report came after that gap. Kept apart from
   * `afterGap`: an offline mark says nothing about whose update it is.
   */
  firmwareAfterGap: Set<string>;
  /** Names that came back online in that gap, released after the list. */
  releaseAfterList: Set<string>;
}

interface ReportedState {
  body: Record<string, unknown>;
  /** When the device reported it, as an ISO timestamp. */
  timestamp: string;
}

interface PathTarget {
  network: NetworkState;
  entry: DeviceEntry;
  mapping: PathMapping;
}

interface PendingRequest {
  network: NetworkState;
  resolve(data: unknown): void;
  reject(err: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

const SELF = "vessels.self";
const RECONNECT_MS = 5000;
const REQUEST_TIMEOUT_MS = 10_000;
/** Bounds earlyState against topics that never become devices (groups). */
const MAX_EARLY_STATES = 256;
/** Zigbee2MQTT echoes this field in the matching bridge/response. */
const TRANSACTION_BYTES = 6;
/** Properties of a device state that report an event, not a state. */
const ACTION_KEY = /^action(_|$)/;
const AVAILABILITY_SUFFIX = "/availability";
/** Wait before asking again for a restart that could not be asked for. */
const RESTART_RETRY_MS = 30_000;
/** How often that is done before waiting for a bridge/info instead. */
const RESTART_TRIES = 5;
const DEVICE_TOPIC_SUFFIXES = ["/set", "/get"];
/** How far back restarts and adapter disconnects are counted. */
export const RECENT_MS = 10 * 60_000;
/**
 * What Zigbee2MQTT logs when its coordinator connection drops while it runs
 * (`controller.ts`); it then stops and its runtime starts it again.
 */
const ADAPTER_DISCONNECTED = /^Adapter disconnected\b/;
/** An error this close before going offline counts as the reason. */
const REASON_WINDOW_MS = 10_000;
/** Longest error text kept; device errors can carry whole frames. */
const MAX_ERROR_LENGTH = 300;
/**
 * Zigbee2MQTT's logger puts the namespace in front of the text, so a
 * bridge/logging message reads `z2m: Adapter disconnected, stopping` or
 * `zh:zboss:driv: ==> Error: …`. Namespaces have no spaces.
 */
const NAMESPACE_PREFIX = /^\S+: /;

/** Elapsed time for counting windows, immune to clock steps. */
function monotonic(): number {
  return performance.now();
}

/** A bridge/logging message without its namespace prefix. */
export function logText(message: string): string {
  return message.replace(NAMESPACE_PREFIX, "");
}

/** Longest start error shown in the one-line plugin status. */
const MAX_NOTE_CAUSE = 120;
/** From this many in `RECENT_MS`, restarts or disconnects are reported. */
export const UNSTABLE_COUNT = 2;

/**
 * A note for the plugin status when Zigbee2MQTT keeps losing its
 * coordinator or restarting; empty while it runs steadily. An espOS
 * coordinator serves one client and lets a newcomer take over, so a second
 * Zigbee2MQTT set up for it makes both drop out in turn.
 */
export function unstableNote(net: {
  coordinator: string;
  recentRestarts: number;
  recentAdapterDisconnects: number;
  failedStarts?: number;
  startError?: { message: string; coordinatorLink: boolean };
}): string {
  const lost = net.recentAdapterDisconnects;
  if (lost >= UNSTABLE_COUNT) {
    return net.coordinator === "espos"
      ? `, lost the espOS coordinator ${String(lost)}× in 10 min; is another Zigbee2MQTT using it?`
      : `, lost the coordinator ${String(lost)}× in 10 min`;
  }
  const failed = net.failedStarts ?? 0;
  if (failed >= UNSTABLE_COUNT) {
    const hint =
      net.coordinator === "espos" && net.startError?.coordinatorLink === true
        ? "; the coordinator does not answer: is it up, and is another Zigbee2MQTT using it?"
        : "";
    const cause = net.startError?.message;
    const shown =
      cause === undefined
        ? ""
        : `: ${cause.length > MAX_NOTE_CAUSE ? `${cause.slice(0, MAX_NOTE_CAUSE)}…` : cause}`;
    return `, fails to start (${String(failed)}× in 10 min)${shown}${hint}`;
  }
  if (net.recentRestarts >= UNSTABLE_COUNT) {
    return `, restarted ${String(net.recentRestarts)}× in 10 min`;
  }
  return "";
}

/**
 * Why a request to an offline Zigbee2MQTT fails, with the error it logged
 * right before going offline when the bridge saw it go.
 */
function offlineMessage(net: NetworkState): string {
  const reason =
    net.offlineSince !== undefined ? net.offlineReason?.message : undefined;
  return `Zigbee2MQTT is offline${reason ? ` (last error: ${reason})` : ""}`;
}

/** Drops the times older than `RECENT_MS` and returns how many are left. */
function countRecent(times: number[], now = monotonic()): number {
  while (times.length > 0 && times[0]! < now - RECENT_MS) times.shift();
  return times.length;
}

const PENDING_UPDATE = new Set(["available", "scheduled", "updating"]);
/** Release notes are shown as a tooltip; some vendors write pages. */
const MAX_RELEASE_NOTES_LENGTH = 1000;

/**
 * Zigbee2MQTT's `update` block, as a pending update; undefined when there
 * is none (`idle`) or the block is not one.
 */
function firmwareUpdate(value: unknown): FirmwareUpdate | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const block = value as Record<string, unknown>;
  const state = block.state;
  if (typeof state !== "string" || !PENDING_UPDATE.has(state)) {
    return undefined;
  }
  const update: FirmwareUpdate = {
    state: state as FirmwareUpdate["state"],
  };
  if (typeof block.installed_version === "number") {
    update.installedVersion = block.installed_version;
  }
  if (typeof block.latest_version === "number") {
    update.latestVersion = block.latest_version;
  }
  if (
    typeof block.latest_release_notes === "string" &&
    block.latest_release_notes !== ""
  ) {
    const notes = block.latest_release_notes;
    update.releaseNotes =
      notes.length > MAX_RELEASE_NOTES_LENGTH
        ? `${notes.slice(0, MAX_RELEASE_NOTES_LENGTH)}…`
        : notes;
  }
  if (typeof block.progress === "number") update.progress = block.progress;
  return update;
}

/**
 * Keeps the newest entry per device in insertion order, dropping the oldest
 * past `MAX_EARLY_STATES` (topics that never become devices, like groups).
 */
function remember<T>(
  map: Map<string, T>,
  name: string,
  value: T,
  keep: (key: string) => boolean = () => false,
): void {
  map.delete(name);
  if (!keep(name)) {
    // Only the names that are not kept count against the cap.
    let others = 0;
    let oldest: string | undefined;
    for (const key of map.keys()) {
      if (keep(key)) continue;
      oldest ??= key;
      others++;
    }
    if (others >= MAX_EARLY_STATES && oldest !== undefined) map.delete(oldest);
  }
  map.set(name, value);
}

/**
 * Whether Zigbee2MQTT's `availability` setting is on: an object with
 * `enabled` in 2.x, `true` or an options object in 1.x.
 */
export function availabilityEnabled(setting: unknown): boolean {
  if (setting === true) return true;
  if (typeof setting !== "object" || setting === null) return false;
  const enabled = (setting as { enabled?: unknown }).enabled;
  return enabled === undefined ? true : enabled === true;
}

/**
 * Zigbee2MQTT's availability payload: `{"state":"online"}` in 2.x, a bare
 * `online`/`offline` with the legacy payload. Undefined for anything else.
 */
export function availabilityState(payload: Buffer): boolean | undefined {
  const body = jsonPayload(payload);
  const state =
    typeof body === "object" && body !== null
      ? (body as { state?: unknown }).state
      : payload.toString("utf8");
  if (state === "online") return true;
  if (state === "offline") return false;
  return undefined;
}

/** Zigbee2MQTT's last_seen in ms since the epoch, when the state has one. */
function lastSeenMs(body: Record<string, unknown>): number | undefined {
  const seen = body.last_seen;
  const ms =
    typeof seen === "number"
      ? seen
      : typeof seen === "string"
        ? Date.parse(seen)
        : Number.NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Zigbee2MQTT's last_seen (ISO_8601, ISO_8601_local or epoch ms) when
 * present, so a retained state keeps the time it was really reported.
 */
function reportedAt(body: Record<string, unknown>): string {
  const date = new Date(lastSeenMs(body) ?? Date.now());
  return Number.isNaN(date.getTime())
    ? new Date().toISOString()
    : date.toISOString();
}

/**
 * When pairing closes, from bridge/info: Zigbee2MQTT 2.x reports
 * `permit_join` and, while it is on, `permit_join_end` in ms since the epoch.
 */
export function pairingEnd(info: unknown): number | undefined {
  const { permit_join: open, permit_join_end: end } = (info ?? {}) as {
    permit_join?: unknown;
    permit_join_end?: unknown;
  };
  return open === true && typeof end === "number" ? end : undefined;
}

/** Whole seconds left until `end`; undefined once it has passed. */
export function secondsUntil(
  end: number | undefined,
  now = Date.now(),
): number | undefined {
  if (end === undefined || end <= now) return undefined;
  return Math.ceil((end - now) / 1000);
}

function jsonPayload(payload: Buffer): unknown {
  try {
    return JSON.parse(payload.toString("utf8"));
  } catch {
    return undefined;
  }
}

export class ZigbeeBridge {
  private client: MqttClientLike | undefined;
  private readonly networks = new Map<string, NetworkState>();
  /** Every path currently served, for PUT dispatch and collision checks. */
  private readonly paths = new Map<string, PathTarget>();
  /** Paths a PUT handler was registered for; the server cannot unregister. */
  private readonly putPaths = new Set<string>();
  /** Paths whose metadata was given a value list (`meta.enum`). */
  private readonly enumPaths: Set<string>;
  private enumPathsChanged = false;
  /**
   * Paths that hold a value from this bridge. A command path is emptied
   * only if it is in here: `identify` never gets a value, and a null would
   * show up in the Data Browser and in recorders as if it had.
   */
  private readonly valued = new Set<string>();
  /** Bridge requests awaiting their response, by transaction id. */
  private readonly pending = new Map<string, PendingRequest>();
  private connected = false;
  /** Re-reports once a restart or disconnect drops out of `RECENT_MS`. */
  private readonly expiryTimers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    private readonly app: BridgeApp,
    private readonly options: BridgeOptions,
  ) {
    this.enumPaths = new Set(options.enumPaths?.load() ?? []);
    for (const net of options.networks) {
      this.networks.set(net.baseTopic, {
        ...net,
        online: undefined,
        offlineSince: undefined,
        restarts: [],
        adapterDisconnects: [],
        lastError: undefined,
        offlineReason: undefined,
        devices: new Map(),
        earlyState: new Map(),
        optionsRequested: false,
        pairingEnd: undefined,
        offline: new Set(),
        held: new Map(),
        lastSeen: new Map(),
        firmware: new Map(),
        restart: "none",
        restartTries: 0,
        restartTimer: undefined,
        restartRequiredKnown: false,
        awaitingList: false,
        afterGap: new Set(),
        firmwareAfterGap: new Set(),
        releaseAfterList: new Set(),
      });
    }
  }

  get isConnected(): boolean {
    return this.connected;
  }

  start(): void {
    const connect = this.options.connect ?? (mqtt.connect as MqttConnect);
    const client = connect(this.options.url, {
      clientId: `${PLUGIN_ID}-${randomBytes(4).toString("hex")}`,
      reconnectPeriod: RECONNECT_MS,
      clean: true,
    });
    this.client = client;
    client.on("connect", () => {
      this.connected = true;
      const topics = [...this.networks.keys()].map((topic) => `${topic}/#`);
      if (topics.length > 0) {
        client.subscribe(topics, (err) => {
          if (err) this.app.error(`MQTT subscribe failed: ${err.message}`);
        });
      }
      this.app.debug(`MQTT connected to ${redactUrl(this.options.url)}`);
      this.options.onChange?.();
    });
    client.on("close", () => {
      if (!this.connected) return;
      this.connected = false;
      // Wait for a fresh bridge/state: a broker that lost its retained
      // messages would otherwise leave the last report standing.
      for (const net of this.networks.values()) {
        net.online = undefined;
        net.offlineSince = undefined;
        // What happens while the bridge cannot see has no known reason.
        net.offlineReason = undefined;
        // Nor can a report from before the gap tell a later one apart from
        // what was missed: freshness is judged again from the replay on.
        net.lastSeen.clear();
        net.awaitingList = true;
        net.afterGap.clear();
        net.firmwareAfterGap.clear();
        net.releaseAfterList.clear();
        // States kept before this gap may belong to whoever had a name then;
        // the broker replays the retained ones.
        net.earlyState.clear();
        // So may an update reported for a name the list did not have yet.
        for (const name of net.firmware.keys()) {
          if (!net.devices.has(name)) net.firmware.delete(name);
        }
      }
      this.options.onChange?.();
    });
    client.on("error", (err) => {
      this.app.debug(`MQTT: ${err.message}`);
    });
    client.on("message", (topic, payload, packet) =>
      this.onMessage(topic, payload, packet?.retain === true),
    );
  }

  async stop(): Promise<void> {
    // Event paths never time out, so nobody else would empty them once the
    // plugin stops; a restart fills them again from the retained states.
    // A settings change can move or drop paths, which a new bridge would
    // not know of.
    this.emptyAll();
    const client = this.client;
    this.client = undefined;
    this.connected = false;
    for (const timer of this.expiryTimers) clearTimeout(timer);
    for (const net of this.networks.values()) {
      clearTimeout(net.restartTimer);
      net.restartTimer = undefined;
    }
    this.expiryTimers.clear();
    for (const [transaction, request] of this.pending) {
      clearTimeout(request.timer);
      request.reject(new Error("stopped"));
      this.pending.delete(transaction);
    }
    if (client === undefined) return;
    await new Promise<void>((resolve) => client.end(true, resolve));
  }

  /** Empties every path this bridge serves, one delta per network. */
  private emptyAll(): void {
    const byNetwork = new Map<NetworkState, string[]>();
    for (const [path, target] of this.paths) {
      if (!this.takeForEmptying(path, target.mapping)) continue;
      const list = byNetwork.get(target.network) ?? [];
      list.push(path);
      byNetwork.set(target.network, list);
    }
    const timestamp = new Date().toISOString();
    for (const [net, paths] of byNetwork) {
      this.app.handleMessage(PLUGIN_ID, {
        updates: [
          {
            $source: this.source(net),
            timestamp,
            values: paths.map((path) => ({ path, value: null })),
          },
        ],
      });
    }
  }

  status(): NetworkStatus[] {
    return [...this.networks.values()].map((net) => ({
      id: net.id,
      baseTopic: net.baseTopic,
      online: net.online,
      offlineSince:
        net.offlineSince === undefined
          ? undefined
          : new Date(net.offlineSince).toISOString(),
      recentRestarts: countRecent(net.restarts),
      recentAdapterDisconnects: countRecent(net.adapterDisconnects),
      offlineReason:
        net.offlineReason === undefined
          ? undefined
          : {
              message: net.offlineReason.message,
              at: new Date(net.offlineReason.at).toISOString(),
            },
      pairingSeconds: secondsUntil(net.pairingEnd),
      devices: [...net.devices.values()].map((entry) => ({
        ieeeAddress: entry.device.ieee_address,
        friendlyName: entry.device.friendly_name,
        model: entry.device.definition?.model,
        vendor: entry.device.definition?.vendor,
        description: entry.device.definition?.description,
        images: deviceImageUrls(API_BASE, net.id, entry.device.definition),
        basePath: entry.basePath,
        enabled: entry.enabled,
        paths: entry.mappings.map((mapping) => ({
          path: mapping.path,
          writable: mapping.writable,
          units: mapping.meta.units,
        })),
        firmwareUpdate: net.firmware.get(entry.device.friendly_name),
      })),
    }));
  }

  /**
   * Open the network for pairing; 0 closes it again. Resolves once
   * Zigbee2MQTT confirmed it; the window itself arrives with bridge/info.
   */
  async permitJoin(networkId: string, seconds: number): Promise<void> {
    const net = this.findNetwork(networkId);
    if (net === undefined) {
      throw new BridgeRequestError(`unknown network "${networkId}"`, 404);
    }
    await this.request(net, "permit_join", { time: seconds });
  }

  /**
   * Rename a device in Zigbee2MQTT. With the default path template the
   * Signal K path follows the new name; a configured base path stays.
   * Resolves once Zigbee2MQTT confirmed the rename.
   */
  async renameDevice(
    networkId: string,
    ieeeAddress: string,
    name: string,
  ): Promise<{ friendlyName: string; basePath: string }> {
    const net = this.findNetwork(networkId);
    if (net === undefined) {
      throw new BridgeRequestError(`unknown network "${networkId}"`, 404);
    }
    const ieee = ieeeAddress.toLowerCase();
    const entry = [...net.devices.values()].find(
      (e) => e.device.ieee_address.toLowerCase() === ieee,
    );
    if (entry === undefined) {
      throw new BridgeRequestError(
        `no device ${ieeeAddress} in ${net.id}`,
        404,
      );
    }
    const to = name.trim();
    if (to === "") throw new BridgeRequestError("the name is empty", 400);

    const { basePath } = this.basePathFor(net, {
      ...entry.device,
      friendly_name: to,
    });
    if (to === entry.device.friendly_name)
      return { friendlyName: to, basePath };
    for (const other of this.networks.values()) {
      for (const e of other.devices.values()) {
        if (e !== entry && e.enabled && e.basePath === basePath) {
          throw new BridgeRequestError(
            `${basePath} is already used by ${e.device.friendly_name}`,
            409,
          );
        }
      }
    }

    await this.request(net, "device/rename", {
      from: entry.device.ieee_address,
      to,
    });
    return { friendlyName: to, basePath };
  }

  private findNetwork(networkId: string): NetworkState | undefined {
    return [...this.networks.values()].find((n) => n.id === networkId);
  }

  /**
   * A bridge request whose bridge/response decides the outcome. While
   * Zigbee2MQTT reports itself offline, nobody would answer, so it fails at
   * once instead of after the timeout.
   */
  private request(
    net: NetworkState,
    name: string,
    body: object,
  ): Promise<unknown> {
    if (net.online === false) {
      return Promise.reject(new BridgeRequestError(offlineMessage(net), 503));
    }
    const transaction = randomBytes(TRANSACTION_BYTES).toString("hex");
    const timeoutMs = this.options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(transaction);
        reject(
          new BridgeRequestError(`Zigbee2MQTT did not answer ${name}`, 504),
        );
      }, timeoutMs);
      this.pending.set(transaction, { network: net, resolve, reject, timer });
      this.publish(`${net.baseTopic}/bridge/request/${name}`, {
        ...body,
        transaction,
      }).catch((err: Error) => {
        clearTimeout(timer);
        this.pending.delete(transaction);
        reject(err);
      });
    });
  }

  private onResponse(payload: Buffer): void {
    const body = jsonPayload(payload) as
      | {
          status?: unknown;
          data?: unknown;
          error?: unknown;
          transaction?: unknown;
        }
      | undefined;
    if (typeof body !== "object" || body === null) return;
    if (typeof body.transaction !== "string") return;
    const request = this.pending.get(body.transaction);
    if (request === undefined) return;
    this.pending.delete(body.transaction);
    clearTimeout(request.timer);
    if (body.status === "ok") {
      request.resolve(body.data);
    } else {
      const message =
        typeof body.error === "string" ? body.error : "request failed";
      request.reject(new BridgeRequestError(message, 400));
    }
  }

  private publish(topic: string, body: object): Promise<void> {
    const client = this.client;
    if (client === undefined || !this.connected) {
      return Promise.reject(new Error("MQTT broker not connected"));
    }
    return new Promise((resolve, reject) => {
      client.publish(topic, JSON.stringify(body), { qos: 1 }, (err) =>
        err ? reject(err) : resolve(),
      );
    });
  }

  private onMessage(topic: string, payload: Buffer, retained = false): void {
    const slash = topic.indexOf("/");
    if (slash < 0) return;
    const net = this.networks.get(topic.slice(0, slash));
    if (net === undefined) return;
    const rest = topic.slice(slash + 1);

    if (rest === "bridge/state") {
      const body = jsonPayload(payload);
      const state =
        typeof body === "object" && body !== null
          ? (body as { state?: unknown }).state
          : payload.toString("utf8");
      const online =
        state === "online" ? true : state === "offline" ? false : undefined;
      if (online === true) {
        // A restart is a return from an offline the bridge saw happen: a
        // retained offline (Zigbee2MQTT stopped with the plugin) or the
        // unknown state after an MQTT reconnect is no news.
        if (net.online === false && net.offlineSince !== undefined) {
          this.noteRecent(net.restarts);
        }
        // Zigbee2MQTT that reports restart_required settles the restart
        // through bridge/info: an offline and online may be no more than
        // its MQTT reconnecting. Without that field, a return from offline
        // is taken as the new run.
        if (net.online === false && !net.restartRequiredKnown) {
          net.restart = "none";
          net.restartTries = 0;
        }
        net.offlineSince = undefined;
      } else if (online === false) {
        // Only a transition the bridge saw has a time and a reason.
        if (net.online === true) {
          net.offlineSince = Date.now();
          const last = net.lastError;
          net.offlineReason =
            last !== undefined && last.tick >= monotonic() - REASON_WINDOW_MS
              ? { message: last.message, at: last.at }
              : undefined;
        }
        this.failPending(net);
      }
      net.online = online;
      this.options.onChange?.();
      return;
    }
    if (rest === "bridge/logging") {
      this.onLogging(net, payload);
      return;
    }
    if (rest === "bridge/devices") {
      const body = jsonPayload(payload);
      if (Array.isArray(body)) this.updateDevices(net, body as Z2mDevice[]);
      return;
    }
    if (rest === "bridge/info") {
      const info = jsonPayload(payload);
      net.pairingEnd = pairingEnd(info);
      this.options.onChange?.();
      this.ensureOptions(net, info);
      return;
    }
    if (rest.startsWith("bridge/response/")) {
      this.onResponse(payload);
      return;
    }
    if (rest.startsWith("bridge/")) return;
    if (rest.endsWith(AVAILABILITY_SUFFIX)) {
      const name = rest.slice(0, -AVAILABILITY_SUFFIX.length);
      if (payload.length === 0) {
        // An empty retained message clears the topic, e.g. after a rename:
        // the device is no longer known as offline, and what was held for
        // it while it was is no report from it.
        net.offline.delete(name);
        net.held.delete(name);
        return;
      }
      const online = availabilityState(payload);
      if (online !== undefined) this.onAvailability(net, name, online);
      return;
    }
    if (DEVICE_TOPIC_SUFFIXES.some((suffix) => rest.endsWith(suffix))) return;

    const body = jsonPayload(payload);
    if (typeof body !== "object" || body === null) {
      // An empty retained message clears the topic, e.g. after a rename.
      net.earlyState.delete(rest);
      net.held.delete(rest);
      this.noteFirmware(net, rest, undefined);
      return;
    }
    // A button's action is an event, but the broker keeps the last one in
    // the device's retained state and hands it to every client that
    // subscribes. Read again on each plugin start or MQTT reconnect, it
    // would look like a new press to anything that reacts to presses. Keys
    // starting with action_ go too, as Zigbee2MQTT keeps none of them in
    // its own state cache either.
    if (retained) {
      for (const key of Object.keys(body)) {
        if (ACTION_KEY.test(key)) delete (body as Record<string, unknown>)[key];
      }
    }
    // Even a state that waits below tells what Zigbee2MQTT has for the
    // device's firmware.
    if ("update" in body) {
      this.noteFirmware(
        net,
        rest,
        firmwareUpdate((body as { update?: unknown }).update),
      );
    }
    const state: ReportedState = {
      body: body as Record<string, unknown>,
      timestamp: reportedAt(body as Record<string, unknown>),
    };
    // An offline device's state waits until the device is back. Being
    // published proves nothing: on start, Zigbee2MQTT publishes every
    // device's cached state after marking the quiet ones offline. A report
    // newer than any seen from the device does, even with availability
    // switched off for it, when no "online" would come; otherwise its
    // "online" releases the held state.
    const seen = lastSeenMs(body as Record<string, unknown>);
    const newest = net.lastSeen.get(rest);
    if (seen !== undefined) {
      remember(net.lastSeen, rest, Math.max(seen, newest ?? seen), (n) =>
        net.devices.has(n),
      );
    }
    if (net.offline.has(rest)) {
      const fresh = seen !== undefined && newest !== undefined && seen > newest;
      if (!fresh) {
        // Only names the device list does not know are capped.
        this.hold(net, rest, state);
        return;
      }
      net.offline.delete(rest);
      net.held.delete(rest);
    }
    // After an MQTT gap, the device list decides whose state this is: kept
    // with what arrives before the list, newest first over a held one.
    if (net.awaitingList) {
      remember(net.earlyState, rest, state, (n) => net.devices.has(n));
      return;
    }
    this.deliverState(net, rest, state);
  }

  /** Keeps a device's pending firmware update, or forgets it. */
  private noteFirmware(
    net: NetworkState,
    name: string,
    update: FirmwareUpdate | undefined,
  ): void {
    const before = net.firmware.get(name);
    if (net.awaitingList) net.firmwareAfterGap.add(name);
    if (update === undefined) {
      net.firmware.delete(name);
    } else {
      remember(net.firmware, name, update, (n) => net.devices.has(n));
    }
    // Progress alone changes nothing the status line shows, and a name the
    // device list does not have yet is not in it: the list reports itself.
    if (before?.state !== update?.state && net.devices.has(name)) {
      this.options.onChange?.();
    }
  }

  /** Emits a device's state, or keeps it until the device list names it. */
  private deliverState(
    net: NetworkState,
    name: string,
    state: ReportedState,
  ): void {
    const entry = net.devices.get(name);
    if (entry === undefined) {
      remember(net.earlyState, name, state);
      return;
    }
    if (entry.enabled) this.emitState(net, entry, state);
  }

  /**
   * Zigbee2MQTT publishes every log line above debug as
   * `{ message, level, namespace }`. Its errors say why it went offline,
   * which bridge/state does not.
   */
  private onLogging(net: NetworkState, payload: Buffer): void {
    // Zigbee2MQTT logs every MQTT publish at info; skip parsing those.
    if (!payload.includes('"error"')) return;
    const body = jsonPayload(payload) as
      { level?: unknown; message?: unknown } | undefined;
    if (typeof body !== "object" || body === null) return;
    if (body.level !== "error" || typeof body.message !== "string") return;
    const message =
      body.message.length > MAX_ERROR_LENGTH
        ? `${body.message.slice(0, MAX_ERROR_LENGTH)}…`
        : body.message;
    net.lastError = { message, at: Date.now(), tick: monotonic() };
    if (ADAPTER_DISCONNECTED.test(logText(body.message))) {
      this.noteRecent(net.adapterDisconnects);
      this.options.onChange?.();
    }
  }

  /** Fails the requests still waiting on a network that went offline. */
  private failPending(net: NetworkState): void {
    for (const [transaction, request] of this.pending) {
      if (request.network !== net) continue;
      clearTimeout(request.timer);
      this.pending.delete(transaction);
      request.reject(new BridgeRequestError(offlineMessage(net), 503));
    }
  }

  /**
   * Records a restart or disconnect now, and reports again once it no
   * longer counts, so the status does not keep it after things settled.
   */
  private noteRecent(times: number[]): void {
    times.push(monotonic());
    const timer = setTimeout(() => {
      this.expiryTimers.delete(timer);
      this.options.onChange?.();
    }, RECENT_MS + 1000);
    timer.unref?.();
    this.expiryTimers.add(timer);
  }

  /**
   * With availability on, Zigbee2MQTT marks a device offline once it missed
   * its check-ins (25 h for battery devices, 10 min for mains devices by
   * default). Its paths then go empty, as the paths never time out on their
   * own; they fill again with its next report, or with the state held for it
   * when availability says it is back.
   */
  private onAvailability(
    net: NetworkState,
    name: string,
    online: boolean,
  ): void {
    if (online) {
      net.offline.delete(name);
      // Until the device list after an MQTT gap says who has the name now,
      // a held state may be another device's: release it after the list.
      if (net.awaitingList) {
        net.releaseAfterList.add(name);
        return;
      }
      const held = net.held.get(name);
      net.held.delete(name);
      if (held !== undefined) this.deliverState(net, name, held);
      return;
    }
    net.offline.add(name);
    if (net.awaitingList) net.afterGap.add(name);
    const early = net.earlyState.get(name);
    net.earlyState.delete(name);
    if (early !== undefined) this.hold(net, name, early);
    const entry = net.devices.get(name);
    if (entry?.enabled) this.emitEmpty(net, entry);
  }

  /** Holds an offline device's state; capped only for unlisted names. */
  private hold(net: NetworkState, name: string, state: ReportedState): void {
    remember(net.held, name, state, (n) => net.devices.has(n));
    if (net.awaitingList) net.afterGap.add(name);
  }

  /** Clears every path of a device, now. */
  private emitEmpty(net: NetworkState, entry: DeviceEntry): void {
    const paths = entry.mappings
      .filter((m) => this.takeForEmptying(m.path, m))
      .map((m) => m.path);
    if (paths.length === 0) return;
    this.app.handleMessage(PLUGIN_ID, {
      updates: [
        {
          $source: this.source(net),
          timestamp: new Date().toISOString(),
          values: paths.map((path) => ({ path, value: null })),
        },
      ],
    });
  }

  /**
   * Zigbee2MQTT does not retain device state by default, so after a
   * Signal K restart a sensor's paths would stay empty until it reports
   * again, which can take an hour. Retained state plus last_seen gives the
   * last values back right away, with the time they were reported.
   * Availability empties the paths of a device that is gone, since the
   * paths never time out on their own. It starts with the next run of
   * Zigbee2MQTT, so a managed Zigbee2MQTT is restarted once for it.
   */
  private ensureOptions(net: NetworkState, info: unknown): void {
    // bridge/info says whether the running Zigbee2MQTT still waits for a
    // restart. A restart that could not be asked for is retried while it
    // does; once it does not, the restart has happened.
    const required = (info as { restart_required?: unknown } | undefined)
      ?.restart_required;
    if (typeof required === "boolean") net.restartRequiredKnown = true;
    if (required === false && net.restart !== "none") {
      net.restart = "none";
      net.restartTries = 0;
    }
    if (net.restart === "needed" && net.online !== false) this.restartZ2m(net);
    // A retained bridge/info outlives the run that published it; ask the
    // next run, whose bridge/info comes once it is online.
    if (net.optionsRequested || net.online === false) return;
    const config = (
      info as
        | {
            config?: {
              device_options?: { retain?: unknown };
              advanced?: { last_seen?: unknown };
              availability?: unknown;
            };
          }
        | undefined
    )?.config;
    if (typeof config !== "object" || config === null) return;
    const options: Record<string, unknown> = {};
    if (config.device_options?.retain !== true) {
      options.device_options = { retain: true };
    }
    const lastSeen = config.advanced?.last_seen;
    if (typeof lastSeen !== "string" || lastSeen === "disable") {
      options.advanced = { last_seen: "ISO_8601" };
    }
    if (!availabilityEnabled(config.availability)) {
      options.availability = { enabled: true };
    }
    // Checked once per plugin start, as the README says: a setting the
    // user switches off later stays off until the next start.
    net.optionsRequested = true;
    if (Object.keys(options).length === 0) return;
    this.request(net, "options", { options }).then(
      (data) => {
        this.app.debug(
          `${net.id}: set Zigbee2MQTT's options ${Object.keys(options).join(", ")}`,
        );
        // Zigbee2MQTT's restart_required stays set for its whole run, so
        // it only says something when availability was just switched on.
        const restart = (data as { restart_required?: unknown } | undefined)
          ?.restart_required;
        if (options.availability === undefined || restart !== true) return;
        if (this.options.managed === false) {
          this.app.debug(
            `${net.id}: Zigbee2MQTT checks availability after its next restart`,
          );
          return;
        }
        net.restart = "needed";
        this.restartZ2m(net);
      },
      (err: Error) => {
        // Let the next bridge/info try again. It is retained, so an MQTT
        // reconnect or a Zigbee2MQTT restart delivers one.
        net.optionsRequested = false;
        // Without an answer, Zigbee2MQTT may have saved availability all
        // the same; the retry would then not ask for it, nor restart.
        const unanswered =
          err instanceof BridgeRequestError && err.statusCode === 504;
        if (
          unanswered &&
          options.availability !== undefined &&
          this.options.managed !== false
        ) {
          net.restart = "needed";
          this.retryRestartLater(net);
        }
        if (this.client === undefined) return;
        this.app.error(
          `${net.id}: could not set Zigbee2MQTT's options: ${err.message}`,
        );
      },
    );
  }

  private restartZ2m(net: NetworkState): void {
    net.restart = "requested";
    this.request(net, "restart", {}).then(
      () => {
        net.restart = "none";
        net.restartTries = 0;
        this.app.debug(`${net.id}: Zigbee2MQTT restarts to check availability`);
      },
      (err: Error) => {
        if (net.restart === "requested") {
          net.restart = "needed";
          this.retryRestartLater(net);
        }
        if (this.client === undefined) return;
        this.app.error(
          `${net.id}: Zigbee2MQTT needs a restart to check availability: ${err.message}`,
        );
      },
    );
  }

  /**
   * A restart still needed is asked for again after a while, a few times,
   * without waiting for the next bridge/info, which an idle Zigbee2MQTT may
   * not publish. Not while it is offline (its return is the restart) or
   * after the bridge stopped.
   */
  private retryRestartLater(net: NetworkState): void {
    if (this.options.managed === false || this.client === undefined) return;
    if (net.restartTries >= RESTART_TRIES) return;
    net.restartTries++;
    clearTimeout(net.restartTimer);
    net.restartTimer = setTimeout(() => {
      net.restartTimer = undefined;
      if (this.client === undefined || !this.connected) return;
      if (net.restart !== "needed" || net.online === false) return;
      this.restartZ2m(net);
    }, RESTART_RETRY_MS);
    net.restartTimer.unref?.();
  }

  private basePathFor(
    net: NetworkState,
    device: Pick<Z2mDevice, "friendly_name" | "ieee_address">,
  ): {
    basePath: string;
    enabled: boolean;
  } {
    const ieee = device.ieee_address.toLowerCase();
    const override = this.options.overrides.find((o) => o.ieeeAddress === ieee);
    return {
      basePath:
        override?.basePath ||
        devicePath(this.options.pathTemplate, net.id, device),
      enabled: override?.enabled ?? true,
    };
  }

  private updateDevices(net: NetworkState, devices: Z2mDevice[]): void {
    const previousIeee = new Map(
      [...net.devices].map(([name, entry]) => [
        name,
        entry.device.ieee_address,
      ]),
    );
    const before = new Map<string, PathTarget>();
    for (const [path, target] of this.paths) {
      if (target.network !== net) continue;
      before.set(path, target);
      this.paths.delete(path);
    }
    net.devices.clear();

    const meta: { path: string; value: PathMeta }[] = [];
    for (const device of devices) {
      if (device.type === "Coordinator" || device.disabled) continue;
      if (!device.definition) continue;
      const { basePath, enabled } = this.basePathFor(net, device);
      const entry: DeviceEntry = { device, basePath, enabled, mappings: [] };
      net.devices.set(device.friendly_name, entry);
      if (!enabled) continue;

      for (const mapping of deviceMappings(device, basePath)) {
        const owner = this.paths.get(mapping.path);
        if (owner !== undefined) {
          this.app.error(
            `${mapping.path} is claimed by both ${owner.entry.device.friendly_name} ` +
              `and ${device.friendly_name}; give one of them its own base path`,
          );
          continue;
        }
        entry.mappings.push(mapping);
        this.paths.set(mapping.path, { network: net, entry, mapping });
        meta.push({ path: mapping.path, value: this.withEnumCleared(mapping) });
        if (mapping.writable) this.ensurePutHandler(mapping.path);
      }
      this.app.debug(
        `${net.id}: ${device.friendly_name} (${device.ieee_address}) → ` +
          `${basePath}, ${entry.mappings.length} paths`,
      );
    }

    if (this.enumPathsChanged) {
      try {
        this.options.enumPaths?.save([...this.enumPaths]);
        // Only once saved: a failed save is tried again with the next list.
        this.enumPathsChanged = false;
      } catch (err) {
        this.app.debug(
          `saving the value-list paths failed: ${(err as Error).message}`,
        );
      }
    }
    if (meta.length > 0) {
      this.app.handleMessage(PLUGIN_ID, {
        updates: [{ $source: this.source(net), meta }],
      });
    }
    // Paths that no device serves any more (renamed, removed, disabled), or
    // that another device serves now, would keep the last value for good,
    // as they never time out.
    const gone = [...before]
      .filter(
        ([path, was]) =>
          this.paths.get(path)?.entry.device.ieee_address !==
            was.entry.device.ieee_address &&
          this.takeForEmptying(path, was.mapping),
      )
      .map(([path]) => path);
    if (gone.length > 0) {
      this.app.handleMessage(PLUGIN_ID, {
        updates: [
          {
            $source: this.source(net),
            timestamp: new Date().toISOString(),
            values: gone.map((path) => ({ path, value: null })),
          },
        ],
      });
    }
    this.forgetOtherDevices(net, previousIeee);
    const release = net.awaitingList ? [...net.releaseAfterList] : [];
    net.awaitingList = false;
    net.afterGap.clear();
    net.firmwareAfterGap.clear();
    net.releaseAfterList.clear();
    for (const [name, entry] of net.devices) {
      const early = net.earlyState.get(name);
      net.earlyState.delete(name);
      if (!entry.enabled) continue;
      // Availability can arrive before the device list.
      if (net.offline.has(name)) {
        this.emitEmpty(net, entry);
        continue;
      }
      // A state released after the gap gives way to one that came later.
      const held = release.includes(name) ? net.held.get(name) : undefined;
      if (release.includes(name)) net.held.delete(name);
      const state = early ?? held;
      if (state !== undefined) this.emitState(net, entry, state);
    }
    this.options.onChange?.();
  }

  /**
   * What is kept per friendly name (offline mark, held state, newest
   * last_seen, pending firmware update) belongs to the device that had the
   * name. It goes with a device that left the list, or whose name another
   * device now has.
   */
  private forgetOtherDevices(
    net: NetworkState,
    previousIeee: Map<string, string>,
  ): void {
    const names = new Set([
      ...net.offline,
      ...net.held.keys(),
      ...net.lastSeen.keys(),
    ]);
    for (const name of names) {
      const now = net.devices.get(name)?.device.ieee_address;
      const was = previousIeee.get(name);
      if (now !== undefined && (was === undefined || was === now)) continue;
      // Replayed after an MQTT gap, it is the current owner's.
      if (now !== undefined && net.afterGap.has(name)) continue;
      net.offline.delete(name);
      net.held.delete(name);
      net.lastSeen.delete(name);
    }
    for (const name of net.firmware.keys()) {
      const now = net.devices.get(name)?.device.ieee_address;
      const was = previousIeee.get(name);
      if (now !== undefined && (was === undefined || was === now)) continue;
      if (now !== undefined && net.firmwareAfterGap.has(name)) continue;
      net.firmware.delete(name);
    }
  }

  /**
   * Whether emptying `path` sends a null: always for a reported value, for
   * a command only once it got one. Either way it holds none afterwards.
   */
  private takeForEmptying(path: string, mapping: PathMapping): boolean {
    return this.valued.delete(path) || mapping.reported;
  }

  private emitState(
    net: NetworkState,
    entry: DeviceEntry,
    state: ReportedState,
  ): void {
    const values: { path: string; value: unknown }[] = [];
    for (const mapping of entry.mappings) {
      if (!(mapping.property in state.body)) continue;
      const value = mapping.toSk(state.body[mapping.property]);
      if (value === undefined) continue;
      values.push({ path: mapping.path, value });
      this.valued.add(mapping.path);
    }
    if (values.length === 0) return;
    this.app.handleMessage(PLUGIN_ID, {
      updates: [
        { $source: this.source(net), timestamp: state.timestamp, values },
      ],
    });
  }

  private source(net: NetworkState): string {
    return `${PLUGIN_ID}.${net.id}`;
  }

  /**
   * A path that had a value list and has none now (another expose, or a
   * device whose values turned numeric) says so, or Signal K would keep
   * offering the old values.
   */
  private withEnumCleared(mapping: PathMapping): PathMeta {
    if (mapping.meta.enum) {
      if (!this.enumPaths.has(mapping.path)) {
        this.enumPaths.add(mapping.path);
        this.enumPathsChanged = true;
      }
      return mapping.meta;
    }
    if (!this.enumPaths.delete(mapping.path)) return mapping.meta;
    this.enumPathsChanged = true;
    return { ...mapping.meta, enum: null };
  }

  private ensurePutHandler(path: string): void {
    if (this.putPaths.has(path)) return;
    this.putPaths.add(path);
    this.app.registerPutHandler(SELF, path, (_context, putPath, value, done) =>
      this.handlePut(putPath, value, done),
    );
  }

  private handlePut(
    path: string,
    value: unknown,
    done: (result: ActionResult) => void,
  ): ActionResult {
    const target = this.paths.get(path);
    if (target === undefined || !target.mapping.writable) {
      return {
        state: "COMPLETED",
        statusCode: 404,
        message: `${path} is not a writable Zigbee value right now`,
      };
    }
    let converted: unknown;
    try {
      converted = target.mapping.fromSk(value);
    } catch (err) {
      return {
        state: "COMPLETED",
        statusCode: 400,
        message: `${path}: ${(err as Error).message}`,
      };
    }
    const topic = `${target.network.baseTopic}/${target.entry.device.friendly_name}/set`;
    this.publish(topic, { [target.mapping.property]: converted }).then(
      () => done({ state: "COMPLETED", statusCode: 200 }),
      (err: Error) =>
        done({ state: "COMPLETED", statusCode: 502, message: err.message }),
    );
    return { state: "PENDING" };
  }
}
