/**
 * Container and file definitions for Mosquitto and the Zigbee2MQTT
 * instances. Pure builders plus the two file writers, so the shape of what
 * gets started is unit-testable.
 *
 * Both containers use host networking: Zigbee2MQTT reaches the broker on
 * 127.0.0.1, Signal K (bare metal or the universal installer's host-network
 * container) reaches both the same way, and the Zigbee2MQTT web interface
 * is directly reachable on the LAN for pairing.
 */

import { randomBytes } from "node:crypto";
import {
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ContainerConfig } from "signalk-container-helper";
import type { PathListStore } from "./bridge.js";
import {
  baseTopic,
  MOSQUITTO_IMAGE,
  type NetworkConfig,
  type Settings,
} from "./config.js";

export const MOSQUITTO_CONTAINER = "zigbee-mosquitto";
/**
 * The Mosquitto image declares VOLUMEs at these paths. Left alone, the
 * runtime attaches anonymous volumes there, which signalk-container counts
 * as volume drift and recreates the broker on every start. Binding the
 * plugin's data directory over both keeps the live mounts equal to the
 * requested ones.
 */
export const MOSQUITTO_DATA_MOUNT = "/mosquitto/data";
const MOSQUITTO_LOG_MOUNT = "/mosquitto/log";
/**
 * The image's `mosquitto` user. Running as it, rather than as root, matters
 * because the image entrypoint runs `chown -R mosquitto /mosquitto` when
 * started as root, which would hand the whole bind-mounted data directory
 * (Zigbee network keys included) to an unmapped uid.
 */
const MOSQUITTO_UID = 1883;
export const Z2M_CONTAINER_PREFIX = "zigbee2mqtt-";
/** Where a USB coordinator appears inside its Zigbee2MQTT container. */
export const COORDINATOR_DEVICE = "/dev/zigbee";

const FRONTEND_TOKEN_FILE = "frontend-token";
const FRONTEND_TOKEN_BYTES = 16;

const MOSQUITTO_MEMORY = "128m";
const Z2M_MEMORY = "512m";

export function z2mContainerName(networkId: string): string {
  return `${Z2M_CONTAINER_PREFIX}${networkId}`;
}

export function mqttServer(settings: Settings): string {
  if (!settings.manageContainers) return settings.brokerUrl;
  return `mqtt://127.0.0.1:${settings.brokerPort}`;
}

/** The broker's scheme and host, for status lines. */
export function redactUrl(url: string): string {
  // Credentials can sit in the user info, the path or the query, so only the
  // scheme and host are shown. "user:secret@broker" parses with "user:" as
  // its scheme and no host, and gets the generic label.
  const unknown = "the configured MQTT broker";
  try {
    const parsed = new URL(url);
    if (parsed.host === "") return unknown;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return unknown;
  }
}

/**
 * Loopback only and anonymous: the broker exists for Zigbee2MQTT and this
 * plugin. Persistence keeps Zigbee2MQTT's retained device list across a
 * broker restart.
 */
export function mosquittoConf(port: number, dataDir: string): string {
  return [
    `listener ${port} 127.0.0.1`,
    "allow_anonymous true",
    "persistence true",
    `persistence_location ${dataDir}/`,
    "log_dest stdout",
    "",
  ].join("\n");
}

export function mosquittoContainer(
  settings: Settings,
  tag: string,
  mount: { source: string; containerPath: string },
): ContainerConfig {
  const dir = `${mount.containerPath}/mosquitto`;
  return {
    image: MOSQUITTO_IMAGE,
    tag,
    networkMode: "host",
    volumes: {
      [MOSQUITTO_DATA_MOUNT]: mount.source,
      [MOSQUITTO_LOG_MOUNT]: mount.source,
    },
    command: ["mosquitto", "-c", `${dir}/mosquitto.conf`],
    // signalk-container maps this uid to the Signal K user, so files the
    // broker writes stay owned by that user on the host.
    user: { inImageUid: MOSQUITTO_UID, inImageGid: MOSQUITTO_UID },
    resources: { memory: MOSQUITTO_MEMORY },
  };
}

/**
 * Written once, when the network directory is new. Zigbee2MQTT rewrites
 * this file itself (generated keys, device names), so it must never be
 * overwritten; everything the plugin controls is passed as environment
 * overrides instead.
 */
export function initialZ2mConfig(net: NetworkConfig): string {
  return [
    "version: 5",
    "homeassistant:",
    "  enabled: false",
    "frontend:",
    "  enabled: true",
    // What the bridge would otherwise ask for, so a new network does not
    // restart for availability right after its first start.
    "availability:",
    "  enabled: true",
    "device_options:",
    "  retain: true",
    "advanced:",
    "  last_seen: ISO_8601",
    `  channel: ${net.channel}`,
    "  network_key: GENERATE",
    "  pan_id: GENERATE",
    "  ext_pan_id: GENERATE",
    "",
  ].join("\n");
}

export function z2mEnv(
  net: NetworkConfig,
  settings: Settings,
  dataDir: string,
  serialPort: string,
  frontendToken: string,
): Record<string, string> {
  const env: Record<string, string> = {
    ZIGBEE2MQTT_DATA: dataDir,
    ZIGBEE2MQTT_CONFIG_MQTT_SERVER: mqttServer(settings),
    ZIGBEE2MQTT_CONFIG_MQTT_BASE_TOPIC: baseTopic(net.id),
    ZIGBEE2MQTT_CONFIG_SERIAL_PORT: serialPort,
    ZIGBEE2MQTT_CONFIG_SERIAL_ADAPTER: net.adapter,
    ZIGBEE2MQTT_CONFIG_FRONTEND_ENABLED: "true",
    ZIGBEE2MQTT_CONFIG_FRONTEND_AUTH_TOKEN: frontendToken,
    ZIGBEE2MQTT_CONFIG_FRONTEND_PORT: String(net.frontendPort),
    ZIGBEE2MQTT_CONFIG_HOMEASSISTANT_ENABLED: "false",
    ZIGBEE2MQTT_CONFIG_OTA_IMAGE_BLOCK_RESPONSE_DELAY: String(
      settings.otaBlockDelay,
    ),
  };
  if (net.coordinator === "usb") {
    env.ZIGBEE2MQTT_CONFIG_SERIAL_BAUDRATE = String(net.baudrate);
    env.ZIGBEE2MQTT_CONFIG_SERIAL_RTSCTS = String(net.rtscts);
  }
  return env;
}

/**
 * The serial device paths signalk-container (1.37+) passes from the host when
 * Signal K's own container cannot see them. It skips any other path it cannot
 * see, so a stick named another way still has to reach Signal K first.
 */
const HOST_PASSED_SERIAL_RE =
  /^\/dev\/(?:serial\/by-(?:id|path)\/[^/]+|tty(?:USB|ACM)\d+)$/;

/** True for a device node, so a directory or a plain file is not a stick. */
export function isCharacterDevice(path: string): boolean {
  try {
    return statSync(path).isCharacterDevice();
  } catch {
    return false;
  }
}

/**
 * Why a USB coordinator cannot be handed to Zigbee2MQTT, or undefined.
 *
 * A stick the host probe found is handed over even when Signal K's own
 * container cannot see it, as long as signalk-container passes that path from
 * the host. Otherwise a stick Signal K cannot see is refused, so Zigbee2MQTT
 * never starts without its coordinator. `onHost` is the host-side probe
 * (undefined when it could not run).
 */
export function usbCoordinatorProblem(
  serialPort: string,
  onHost: boolean | undefined,
  visibleToSignalK: boolean,
): string | undefined {
  if (onHost === false) {
    return `${serialPort} is not plugged in; plug it in and restart the plugin`;
  }
  if (visibleToSignalK) return undefined;
  if (onHost === true && HOST_PASSED_SERIAL_RE.test(serialPort)) {
    return undefined;
  }
  const what =
    onHost === true
      ? `${serialPort} is plugged in, but the Signal K container cannot see it`
      : `${serialPort} is not visible to Signal K (unplugged, or not passed to its container)`;
  return (
    `${what}. Use its /dev/serial/by-id/… link, or with the universal ` +
    `installer run "signalk hardware rescan" (it restarts Signal K); ` +
    "otherwise pass the device to the Signal K container."
  );
}

/**
 * Whether a USB network's container is worth asking about: it should be
 * running (or its last recreate failed), and Zigbee2MQTT is not online (or
 * the bridge cannot tell).
 */
export function exitCheckNeeded(
  phase: string,
  online: boolean | undefined,
): boolean {
  return (phase === "running" || phase === "error") && online !== true;
}

/** The longest time between two recreates that keep failing. */
export const MAX_EXIT_RETRY_MS = 15 * 60_000;

/**
 * Extra wait before the next recreate, after `failures` recreates in a row
 * failed: none after the first, so it is retried on the next check, then
 * doubling per failure. Checks run every `intervalMs`, so the wait is capped
 * one interval short of {@link MAX_EXIT_RETRY_MS} to keep attempts within it.
 */
export function exitRetryDelayMs(failures: number, intervalMs: number): number {
  if (failures <= 1) return 0;
  return Math.min(
    intervalMs * 2 ** (failures - 1),
    MAX_EXIT_RETRY_MS - intervalMs,
  );
}

/** First wait before trying a failed espOS network start again. */
export const START_RETRY_MS = 30_000;

/**
 * Wait before the next try of an espOS network start that failed
 * `failures` times in a row: 30 s, then doubling, up to
 * {@link MAX_EXIT_RETRY_MS}.
 */
export function startRetryDelayMs(failures: number): number {
  return Math.min(
    START_RETRY_MS * 2 ** Math.max(0, failures - 1),
    MAX_EXIT_RETRY_MS,
  );
}

/** A wait as people read it: whole seconds below a minute, else minutes. */
export function describeDelay(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${String(seconds)} s`;
  return `${String(Math.round(seconds / 60))} min`;
}

/**
 * When the next recreate may start, counted from when the failed one
 * started: a slow failure (an image pull that timed out) does not stretch
 * the gap between two attempts beyond the back-off.
 */
export function nextRetryAt(
  attemptStart: number,
  failures: number,
  intervalMs: number,
): number {
  return attemptStart + exitRetryDelayMs(failures, intervalMs);
}

/**
 * Whether a recreate has to wait for the back-off after failed ones. A
 * replugged stick is recreated at once, since its new node is a real change;
 * an exited container and a stuck report wait.
 */
export function recreateDeferred(
  reason: "exited" | "stuck" | "pluggedIn",
  now: number,
  retryAt: number | undefined,
): boolean {
  return reason !== "pluggedIn" && now < (retryAt ?? 0);
}

/**
 * Whether the back-off after failed recreates can end without a recreate:
 * only once Zigbee2MQTT is online. A container that merely runs again may
 * be the one a stuck recreate could not fix.
 */
export function recoveryEstablished(online: boolean | undefined): boolean {
  return online === true;
}

/** Whether a container that should run is stopped or was removed. */
export function containerGone(state: string): boolean {
  return state === "stopped" || state === "missing";
}

export interface CoordinatorAccess {
  /** What Zigbee2MQTT opens: /dev/zigbee or tcp://ip:port. */
  serialPort: string;
  devices?: string[];
  groupAdd?: string[];
}

export function z2mContainer(
  net: NetworkConfig,
  settings: Settings,
  image: string,
  tag: string,
  mount: { source: string; containerPath: string },
  access: CoordinatorAccess,
  frontendToken: string,
): ContainerConfig {
  const config: ContainerConfig = {
    image,
    tag,
    networkMode: "host",
    volumes: { "/data": mount.source },
    env: z2mEnv(
      net,
      settings,
      `${mount.containerPath}/networks/${net.id}`,
      access.serialPort,
      frontendToken,
    ),
    resources: { memory: Z2M_MEMORY },
  };
  if (access.devices) config.devices = access.devices;
  if (access.groupAdd) config.groupAdd = access.groupAdd;
  return config;
}

/** The plugin owns mosquitto.conf; it is rewritten on every start. */
export async function writeMosquittoFiles(
  hostDataDir: string,
  settings: Settings,
  containerDataDir: string,
): Promise<void> {
  const dir = join(hostDataDir, "mosquitto");
  await mkdir(join(dir, "data"), { recursive: true });
  await writeFile(
    join(dir, "mosquitto.conf"),
    mosquittoConf(settings.brokerPort, `${containerDataDir}/mosquitto/data`),
  );
}

/**
 * Seeds a new network directory and returns its web interface token.
 *
 * Host networking puts the Zigbee2MQTT interface on the LAN, where it would
 * give anyone full control of the Zigbee network; the token closes that.
 * It is generated once per network and kept next to Zigbee2MQTT's data.
 */
export async function ensureZ2mFiles(
  hostDataDir: string,
  net: NetworkConfig,
): Promise<{ frontendToken: string }> {
  const dir = join(hostDataDir, "networks", net.id);
  await mkdir(dir, { recursive: true });
  const file = join(dir, "configuration.yaml");
  if (!existsSync(file)) await writeFile(file, initialZ2mConfig(net));

  const tokenFile = join(dir, FRONTEND_TOKEN_FILE);
  if (existsSync(tokenFile)) {
    const stored = (await readFile(tokenFile, "utf8")).trim();
    if (stored !== "") return { frontendToken: stored };
  }
  const frontendToken = randomBytes(FRONTEND_TOKEN_BYTES).toString("hex");
  await writeFile(tokenFile, `${frontendToken}\n`, { mode: 0o600 });
  return { frontendToken };
}

/**
 * Lines Zigbee2MQTT logs around every failed start that name no cause
 * (`controller.ts`), so the cause is the error before them.
 */
const GENERIC_START_ERRORS = [
  /^z2m: Error while starting zigbee-herdsman$/,
  /^z2m: Failed to start zigbee-herdsman$/,
  /^z2m: Check https?:\/\//,
];
/** The first line of every Zigbee2MQTT start. */
const STARTING = /^\[[^\]]*\]\s+info:\s*z2m: Starting Zigbee2MQTT version/;
/** What Zigbee2MQTT logs right before the error that ended its start. */
const EXITING = /^z2m: Exiting\.\.\.$/;
/** Longest start error kept; adapter errors can carry whole frames. */
const MAX_START_ERROR_LENGTH = 300;
// eslint-disable-next-line no-control-regex
const ANSI_COLOR = /\x1b\[[0-9;]*m/g;
/** A Zigbee2MQTT console line: `[2026-12-07 09:44:08] error: \tz2m: …`. */
const ERROR_LINE = /^\[[^\]]*\]\s+error:\s*(.*)$/;

/**
 * The cause of Zigbee2MQTT's last failed start, from its container log:
 * the last error line that is not one it logs for every failed start.
 * Zigbee2MQTT connects to MQTT only once zigbee-herdsman has started, so a
 * start that fails earlier leaves no trace on bridge/logging.
 */
export function startErrorFromLogs(lines: string[]): string | undefined {
  // Each start logs "Starting Zigbee2MQTT version". The cause is that of
  // the last start that logged errors, or none when those errors name
  // none; a start still under way without errors keeps the one before.
  let cause: string | undefined;
  let afterExit: string | undefined;
  let last: string | undefined;
  let failed = false;
  const settle = () => {
    if (failed) cause = afterExit || last;
  };
  for (const raw of lines) {
    const line = raw.replace(ANSI_COLOR, "");
    if (STARTING.test(line)) {
      settle();
      afterExit = undefined;
      last = undefined;
      failed = false;
      continue;
    }
    const text = ERROR_LINE.exec(line)?.[1]?.trim();
    if (!text) continue;
    failed = true;
    if (EXITING.test(text)) {
      // The thrown error follows "Exiting..."; hints may follow it.
      afterExit = "";
      continue;
    }
    if (GENERIC_START_ERRORS.some((re) => re.test(text))) continue;
    if (afterExit === "") afterExit = text;
    last = text;
  }
  settle();
  if (cause === undefined) return undefined;
  return cause.length > MAX_START_ERROR_LENGTH
    ? `${cause.slice(0, MAX_START_ERROR_LENGTH)}…`
    : cause;
}

/**
 * Whether a start error says the coordinator did not answer or the link
 * to it broke: zigbee-herdsman's send timeouts and socket errors.
 */
export function coordinatorLinkError(text: string): boolean {
  // Zigbee2MQTT's own MQTT connection fails with the same socket errors.
  if (/^z2m: MQTT\b/.test(text)) return false;
  return /after \d+ ?ms|Failure send|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT/i.test(
    text,
  );
}

/**
 * The paths given a value list, in `enum-paths.json` in the plugin's data
 * directory. A missing or unreadable file reads as none.
 */
export function enumPathsFile(dir: string): PathListStore {
  const file = join(dir, "enum-paths.json");
  return {
    load: () => {
      try {
        const list: unknown = JSON.parse(readFileSync(file, "utf8"));
        return Array.isArray(list)
          ? list.filter((p): p is string => typeof p === "string")
          : [];
      } catch {
        return [];
      }
    },
    save: (paths) => {
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, `${JSON.stringify([...paths].sort(), null, 2)}\n`);
      renameSync(tmp, file);
    },
  };
}
