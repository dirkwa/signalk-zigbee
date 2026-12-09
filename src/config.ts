/**
 * Plugin settings: schema, defaults and validation.
 *
 * One Zigbee2MQTT instance runs per coordinator, because Zigbee2MQTT drives
 * exactly one coordinator. Several coordinators therefore mean several
 * independent Zigbee networks, each with its own MQTT base topic and
 * frontend port. They are never merged.
 */

import { posix } from "node:path";

export const PLUGIN_ID = "signalk-zigbee";

export const MOSQUITTO_IMAGE = "eclipse-mosquitto";
export const MOSQUITTO_DEFAULT_TAG = "2.0.22";

export const Z2M_OFFICIAL_IMAGE = "ghcr.io/koenkk/zigbee2mqtt";
export const Z2M_OFFICIAL_DEFAULT_TAG = "2.14.2";
/**
 * Zigbee2MQTT patched for ESP32 coordinators reached over TCP: longer
 * timeouts and working coordinator backup/restore. Published as `latest`
 * and `sha-*` tags only.
 */
export const Z2M_ESPOS_IMAGE = "ghcr.io/tostmann/zigbee2mqtt-esp32";
/**
 * A fixed build, bumped on purpose with a plugin release: `latest` gives
 * every new install, or a pull after the image was pruned, whatever
 * upstream pushed last. This build (Zigbee2MQTT 2.14.2, commit 23b988c,
 * built 2026-10-06) is what `latest` pointed to on 2026-12-07.
 */
export const Z2M_ESPOS_DEFAULT_TAG = "sha-23b988c";
/** The Zigbee2MQTT release in `Z2M_ESPOS_DEFAULT_TAG`, for the settings. */
const Z2M_ESPOS_DEFAULT_VERSION = "2.14.2";

/** TCP port an espOS Zigbee coordinator serves the ZBOSS NCP protocol on. */
export const ESPOS_COORDINATOR_PORT = 6638;
/** Adapter driver Zigbee2MQTT uses for an espOS coordinator. */
export const ESPOS_ADAPTER = "zboss";
/**
 * mDNS service type espOS Zigbee coordinators advertise, without the
 * leading underscore and protocol (bonjour-service form).
 */
export const ESPOS_MDNS_SERVICE = "espos-zigbee";

export const ADAPTERS = [
  "ember",
  "zstack",
  "deconz",
  "zigate",
  "zboss",
] as const;
export type Adapter = (typeof ADAPTERS)[number];

export type CoordinatorKind = "usb" | "espos";

export const DEFAULT_BROKER_PORT = 1883;
export const DEFAULT_FRONTEND_PORT = 8099;
export const DEFAULT_CHANNEL = 11;
export const DEFAULT_PATH_TEMPLATE = "zigbee.{network}.{name}";

/** Network ids become container names, topics and path segments. */
const NETWORK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/;

export interface NetworkConfig {
  id: string;
  enabled: boolean;
  coordinator: CoordinatorKind;
  /** USB: host path of the coordinator, ideally a /dev/serial/by-id link. */
  serialPort: string;
  adapter: Adapter;
  baudrate: number;
  rtscts: boolean;
  /**
   * espOS: an IPv4 address, a hostname, or the mDNS instance name / espOS
   * device id the coordinator advertises.
   */
  esposAddress: string;
  /** Empty means the default image for the coordinator kind. */
  image: string;
  /** Empty means the default tag for the chosen image. */
  imageTag: string;
  /** Only applied when the network is first formed. */
  channel: number;
  frontendPort: number;
}

export interface DeviceOverride {
  ieeeAddress: string;
  /** Replaces the path template for this device. */
  basePath: string;
  enabled: boolean;
}

export interface Settings {
  /**
   * False: Mosquitto and Zigbee2MQTT run elsewhere, and the plugin only
   * connects to `brokerUrl`.
   */
  manageContainers: boolean;
  /** The broker to use when containers are not managed. */
  brokerUrl: string;
  brokerPort: number;
  mosquittoTag: string;
  pathTemplate: string;
  /** Zigbee2MQTT's `ota.image_block_response_delay`, in milliseconds. */
  otaBlockDelay: number;
  networks: NetworkConfig[];
  devices: DeviceOverride[];
}

type Raw = Record<string, unknown>;

function str(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : fallback;
}

function int(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value)
    ? value
    : fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function records(value: unknown): Raw[] {
  return Array.isArray(value)
    ? value.filter(
        (entry): entry is Raw => typeof entry === "object" && entry !== null,
      )
    : [];
}

function network(raw: Raw, index: number): NetworkConfig {
  const coordinator: CoordinatorKind =
    raw.coordinator === "espos" ? "espos" : "usb";
  const adapter = ADAPTERS.includes(raw.adapter as Adapter)
    ? (raw.adapter as Adapter)
    : "ember";
  return {
    id: str(raw.id, index === 0 ? "main" : `net${index + 1}`),
    enabled: bool(raw.enabled, true),
    coordinator,
    serialPort: str(raw.serialPort, ""),
    adapter: coordinator === "espos" ? ESPOS_ADAPTER : adapter,
    baudrate: int(raw.baudrate, 115200),
    rtscts: bool(raw.rtscts, false),
    esposAddress: str(raw.esposAddress, ""),
    image: str(raw.image, ""),
    imageTag: str(raw.imageTag, ""),
    channel: int(raw.channel, DEFAULT_CHANNEL),
    frontendPort: int(raw.frontendPort, DEFAULT_FRONTEND_PORT + index),
  };
}

/**
 * Zigbee2MQTT answers OTA block requests at most every 250 ms, a pace meant
 * for networks of a hundred devices. A boat has a handful, so it gets 50 ms,
 * Zigbee2MQTT's minimum; the device's own request pace then sets the speed.
 */
export const DEFAULT_OTA_BLOCK_DELAY = 50;
const MIN_OTA_BLOCK_DELAY = 50;
const MAX_OTA_BLOCK_DELAY = 5000;

function otaBlockDelay(value: unknown): number {
  const ms =
    typeof value === "number" && Number.isFinite(value)
      ? Math.round(value)
      : DEFAULT_OTA_BLOCK_DELAY;
  // Zigbee2MQTT refuses to start below its minimum.
  return Math.min(MAX_OTA_BLOCK_DELAY, Math.max(MIN_OTA_BLOCK_DELAY, ms));
}

/** Signal K does not seed schema defaults into start(); this does. */
export function applyDefaults(raw: Raw): Settings {
  return {
    manageContainers: bool(raw.manageContainers, true),
    brokerUrl: str(raw.brokerUrl, ""),
    brokerPort: int(raw.brokerPort, DEFAULT_BROKER_PORT),
    mosquittoTag: str(raw.mosquittoTag, MOSQUITTO_DEFAULT_TAG),
    pathTemplate: str(raw.pathTemplate, DEFAULT_PATH_TEMPLATE),
    otaBlockDelay: otaBlockDelay(raw.otaBlockDelay),
    networks: records(raw.networks).map(network),
    devices: records(raw.devices)
      .map((entry) => ({
        ieeeAddress: str(entry.ieeeAddress, "").toLowerCase(),
        basePath: str(entry.basePath, ""),
        enabled: bool(entry.enabled, true),
      }))
      .filter((entry) => entry.ieeeAddress !== ""),
  };
}

/** The image and tag a network runs. */
export function z2mImage(net: NetworkConfig): { image: string; tag: string } {
  const image =
    net.image ||
    (net.coordinator === "espos" ? Z2M_ESPOS_IMAGE : Z2M_OFFICIAL_IMAGE);
  const defaultTag =
    image === Z2M_ESPOS_IMAGE
      ? Z2M_ESPOS_DEFAULT_TAG
      : image === Z2M_OFFICIAL_IMAGE
        ? Z2M_OFFICIAL_DEFAULT_TAG
        : "latest";
  return { image, tag: net.imageTag || defaultTag };
}

export function baseTopic(networkId: string): string {
  return `zigbee2mqtt-${networkId}`;
}

/** The udev link directories, an easy pick for the stick itself. */
const SERIAL_DIRECTORY_PATTERN = /^\/dev\/serial(?:\/by-(?:id|path))?\/?$/;

/** True for a udev link directory rather than a stick's link inside it. */
export function isSerialDirectory(serialPort: string): boolean {
  // Normalized, so "/dev/serial/by-id/." or "/dev/serial//by-id" match too.
  return SERIAL_DIRECTORY_PATTERN.test(posix.normalize(serialPort));
}

/** The URL schemes the MQTT client can connect with. */
const BROKER_PROTOCOLS = new Set(["mqtt:", "mqtts:", "ws:", "wss:"]);

/** A URL the MQTT client can connect to: known scheme, parseable, a host. */
export function isBrokerUrl(url: string): boolean {
  // Parsed here so a malformed URL never reaches the MQTT client, whose
  // legacy parser warns with the URL, password included, on stderr.
  try {
    const parsed = new URL(url);
    return BROKER_PROTOCOLS.has(parsed.protocol) && parsed.hostname !== "";
  } catch {
    return false;
  }
}

/** Problems that make the configuration unusable, one sentence each. */
export function validate(settings: Settings): string[] {
  const problems: string[] = [];
  if (!settings.manageContainers && !isBrokerUrl(settings.brokerUrl)) {
    problems.push(
      "Without managed containers the plugin needs the URL of the MQTT " +
        "broker, e.g. mqtt://192.168.1.10:1883.",
    );
  }
  const ids = new Set<string>();
  const ports = new Map<number, string>([[settings.brokerPort, "the broker"]]);

  for (const net of settings.networks) {
    if (!NETWORK_ID_PATTERN.test(net.id)) {
      problems.push(
        `Network id "${net.id}" must be lowercase letters, digits and dashes.`,
      );
    }
    if (ids.has(net.id)) problems.push(`Network id "${net.id}" is used twice.`);
    ids.add(net.id);

    // Coordinator, image and port belong to a Zigbee2MQTT someone else runs.
    if (!net.enabled || !settings.manageContainers) continue;
    const portOwner = ports.get(net.frontendPort);
    if (portOwner !== undefined) {
      problems.push(
        `Network "${net.id}" uses port ${net.frontendPort}, which ${portOwner} already uses.`,
      );
    }
    ports.set(net.frontendPort, `network "${net.id}"`);

    if (net.coordinator === "usb" && !net.serialPort.startsWith("/dev/")) {
      problems.push(
        `Network "${net.id}" needs the serial port of its USB coordinator.`,
      );
    } else if (net.coordinator === "usb" && isSerialDirectory(net.serialPort)) {
      problems.push(
        `Network "${net.id}": ${net.serialPort} is a directory; choose the ` +
          "stick's link inside it.",
      );
    }
    if (net.coordinator === "espos" && net.esposAddress === "") {
      problems.push(
        `Network "${net.id}" needs the address or mDNS name of its espOS coordinator.`,
      );
    }
  }
  return problems;
}

export const CONFIG_SCHEMA = {
  type: "object",
  properties: {
    networks: {
      type: "array",
      title: "Zigbee networks",
      description:
        "One entry per coordinator. Each coordinator forms its own Zigbee " +
        "network and gets its own Zigbee2MQTT container; devices pair with " +
        "exactly one of them.",
      items: {
        type: "object",
        required: ["id", "coordinator"],
        properties: {
          id: {
            type: "string",
            title: "Network id",
            description:
              "Short name, e.g. main or flybridge. Used in container names, " +
              "MQTT topics and the default Signal K paths.",
            default: "main",
          },
          enabled: { type: "boolean", title: "Enabled", default: true },
          coordinator: {
            type: "string",
            title: "Coordinator",
            enum: ["usb", "espos"],
            enumNames: [
              "USB stick on this host",
              "espOS device on the network",
            ],
            default: "usb",
          },
          serialPort: {
            type: "string",
            title: "Serial port (USB)",
            description:
              "Prefer the /dev/serial/by-id/… link, it survives replugging.",
          },
          adapter: {
            type: "string",
            title: "Adapter driver (USB)",
            description:
              "ember: Silicon Labs EFR32 (Sonoff ZBDongle-E, SkyConnect). " +
              "zstack: TI CC26xx (Sonoff ZBDongle-P). espOS coordinators " +
              "always use zboss.",
            enum: [...ADAPTERS],
            default: "ember",
          },
          baudrate: {
            type: "integer",
            title: "Baud rate (USB)",
            default: 115200,
          },
          rtscts: {
            type: "boolean",
            title: "Hardware flow control (USB)",
            default: false,
          },
          esposAddress: {
            type: "string",
            title: "espOS coordinator",
            description:
              "IPv4 address, hostname, or the name / device id the " +
              "coordinator advertises over mDNS. The coordinator accepts a " +
              "single connection, which Zigbee2MQTT holds.",
          },
          image: {
            type: "string",
            title: "Zigbee2MQTT image",
            description:
              `Empty: ${Z2M_OFFICIAL_IMAGE} for USB, ${Z2M_ESPOS_IMAGE} for ` +
              "espOS (longer TCP timeouts, coordinator backup and restore).",
            examples: [Z2M_OFFICIAL_IMAGE, Z2M_ESPOS_IMAGE],
          },
          imageTag: {
            type: "string",
            title: "Image tag",
            description: `Empty: ${Z2M_OFFICIAL_DEFAULT_TAG} for the official image, ${Z2M_ESPOS_DEFAULT_TAG} (Zigbee2MQTT ${Z2M_ESPOS_DEFAULT_VERSION}) for the espOS image.`,
          },
          channel: {
            type: "integer",
            title: "Zigbee channel",
            description:
              "Used only when the network is formed for the first time.",
            minimum: 11,
            maximum: 26,
            default: DEFAULT_CHANNEL,
          },
          frontendPort: {
            type: "integer",
            title: "Zigbee2MQTT web interface port",
            default: DEFAULT_FRONTEND_PORT,
          },
        },
      },
    },
    pathTemplate: {
      type: "string",
      title: "Signal K path template",
      description:
        "Where a device's values land unless the device has its own base " +
        "path below. Placeholders: {network}, {name} (Zigbee2MQTT friendly " +
        "name, camelCased) and {ieee}.",
      default: DEFAULT_PATH_TEMPLATE,
    },
    devices: {
      type: "array",
      title: "Per-device paths",
      description:
        "Give a device a meaningful place in Signal K, e.g. " +
        "environment.inside.saloon for a climate sensor.",
      items: {
        type: "object",
        required: ["ieeeAddress"],
        properties: {
          ieeeAddress: {
            type: "string",
            title: "IEEE address",
            description: "As shown by Zigbee2MQTT, e.g. 0x00124b0029fd1234.",
          },
          basePath: { type: "string", title: "Base path" },
          enabled: {
            type: "boolean",
            title: "Publish to Signal K",
            default: true,
          },
        },
      },
    },
    otaBlockDelay: {
      type: "integer",
      title: "Firmware update block interval (ms)",
      description:
        "The shortest time between two blocks of a device firmware update. " +
        "50 ms suits a boat with a few devices; raise it " +
        "if switches and sensors respond slowly during an update or " +
        "updates abort. Zigbee2MQTT's own default is 250 ms, meant for " +
        "homes with a hundred devices. Only for Zigbee2MQTT the plugin runs.",
      minimum: MIN_OTA_BLOCK_DELAY,
      maximum: MAX_OTA_BLOCK_DELAY,
      default: DEFAULT_OTA_BLOCK_DELAY,
    },
    manageContainers: {
      type: "boolean",
      title: "Run Mosquitto and Zigbee2MQTT",
      description:
        "Off: use a broker and Zigbee2MQTT that run elsewhere. The plugin " +
        "then starts no containers and reads each network under the MQTT " +
        "base topic zigbee2mqtt-<network id>; coordinator, image and port " +
        "settings are not used.",
      default: true,
    },
    brokerUrl: {
      type: "string",
      title: "MQTT broker URL",
      description:
        "Only without managed containers, e.g. mqtt://192.168.1.10:1883 " +
        "or mqtt://user:password@host:1883.",
    },
    brokerPort: {
      type: "integer",
      title: "MQTT broker port",
      description: "Mosquitto listens on 127.0.0.1 only.",
      default: DEFAULT_BROKER_PORT,
    },
    mosquittoTag: {
      type: "string",
      title: "Mosquitto image tag",
      default: MOSQUITTO_DEFAULT_TAG,
    },
  },
} as const;

export const UI_SCHEMA = {
  "ui:order": [
    "networks",
    "pathTemplate",
    "devices",
    "manageContainers",
    "brokerUrl",
    "brokerPort",
    "mosquittoTag",
    "otaBlockDelay",
  ],
} as const;
