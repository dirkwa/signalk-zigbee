import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyDefaults } from "../src/config.js";
import {
  enumPathsFile,
  containerGone,
  ensureZ2mFiles,
  exitCheckNeeded,
  exitRetryDelayMs,
  initialZ2mConfig,
  MAX_EXIT_RETRY_MS,
  isCharacterDevice,
  mosquittoConf,
  mosquittoContainer,
  mqttServer,
  nextRetryAt,
  recoveryEstablished,
  redactUrl,
  recreateDeferred,
  usbCoordinatorProblem,
  writeMosquittoFiles,
  z2mContainer,
} from "../src/stack.js";

const MOUNT = {
  source: "/var/lib/signalk/plugin-config-data/signalk-zigbee",
  containerPath: "/data",
};
const USB = "/dev/serial/by-id/usb-stick-if00-port0";

const settings = applyDefaults({
  networks: [
    { id: "main", serialPort: USB, rtscts: false },
    { id: "fly", coordinator: "espos", esposAddress: "zb-gw" },
  ],
});
const [usbNet, esposNet] = settings.networks;

describe("mosquitto", () => {
  it("listens on loopback only and persists", () => {
    const conf = mosquittoConf(1883, "/data/mosquitto/data");
    expect(conf).toContain("listener 1883 127.0.0.1");
    expect(conf).toContain("persistence_location /data/mosquitto/data/");
    expect(conf).not.toContain("user root");
  });

  it("runs on the host network with the plugin's config", () => {
    const brokerMount = { ...MOUNT, containerPath: "/mosquitto/data" };
    expect(mosquittoContainer(settings, "2.0.22", brokerMount)).toMatchObject({
      image: "eclipse-mosquitto",
      tag: "2.0.22",
      networkMode: "host",
      volumes: {
        "/mosquitto/data": MOUNT.source,
        "/mosquitto/log": MOUNT.source,
      },
      command: ["mosquitto", "-c", "/mosquitto/data/mosquitto/mosquitto.conf"],
      user: { inImageUid: 1883, inImageGid: 1883 },
    });
  });

  it("writes its files into the data dir", async () => {
    const dir = mkdtempSync(join(tmpdir(), "skz-"));
    await writeMosquittoFiles(dir, settings, "/data");
    expect(
      readFileSync(join(dir, "mosquitto", "mosquitto.conf"), "utf8"),
    ).toContain("persistence_location /data/mosquitto/data/");
  });
});

describe("zigbee2mqtt", () => {
  it("passes a USB coordinator as /dev/zigbee", () => {
    const config = z2mContainer(
      usbNet!,
      settings,
      "ghcr.io/koenkk/zigbee2mqtt",
      "2.14.2",
      MOUNT,
      {
        serialPort: "/dev/zigbee",
        devices: [`${USB}:/dev/zigbee`],
        groupAdd: ["dialout"],
      },
      "tok-main",
    );
    expect(config).toMatchObject({
      networkMode: "host",
      devices: [`${USB}:/dev/zigbee`],
      groupAdd: ["dialout"],
    });
    expect(config.env).toEqual({
      ZIGBEE2MQTT_DATA: "/data/networks/main",
      ZIGBEE2MQTT_CONFIG_MQTT_SERVER: "mqtt://127.0.0.1:1883",
      ZIGBEE2MQTT_CONFIG_MQTT_BASE_TOPIC: "zigbee2mqtt-main",
      ZIGBEE2MQTT_CONFIG_SERIAL_PORT: "/dev/zigbee",
      ZIGBEE2MQTT_CONFIG_SERIAL_ADAPTER: "ember",
      ZIGBEE2MQTT_CONFIG_SERIAL_BAUDRATE: "115200",
      ZIGBEE2MQTT_CONFIG_SERIAL_RTSCTS: "false",
      ZIGBEE2MQTT_CONFIG_FRONTEND_ENABLED: "true",
      ZIGBEE2MQTT_CONFIG_FRONTEND_AUTH_TOKEN: "tok-main",
      ZIGBEE2MQTT_CONFIG_FRONTEND_PORT: "8099",
      ZIGBEE2MQTT_CONFIG_HOMEASSISTANT_ENABLED: "false",
      ZIGBEE2MQTT_CONFIG_OTA_IMAGE_BLOCK_RESPONSE_DELAY: "50",
    });
  });

  it("points an espOS network at the coordinator over TCP", () => {
    const config = z2mContainer(
      esposNet!,
      settings,
      "ghcr.io/tostmann/zigbee2mqtt-esp32",
      "latest",
      MOUNT,
      { serialPort: "tcp://192.168.0.77:6638" },
      "tok-fly",
    );
    expect(config.devices).toBeUndefined();
    expect(config.env).toMatchObject({
      ZIGBEE2MQTT_CONFIG_SERIAL_PORT: "tcp://192.168.0.77:6638",
      ZIGBEE2MQTT_CONFIG_SERIAL_ADAPTER: "zboss",
      ZIGBEE2MQTT_CONFIG_MQTT_BASE_TOPIC: "zigbee2mqtt-fly",
      ZIGBEE2MQTT_CONFIG_FRONTEND_PORT: "8100",
      ZIGBEE2MQTT_CONFIG_FRONTEND_AUTH_TOKEN: "tok-fly",
    });
    expect(config.env).not.toHaveProperty("ZIGBEE2MQTT_CONFIG_SERIAL_BAUDRATE");
  });

  it("seeds a new network once and never overwrites Zigbee2MQTT's file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "skz-"));
    await ensureZ2mFiles(dir, usbNet!);
    const file = join(dir, "networks", "main", "configuration.yaml");
    expect(readFileSync(file, "utf8")).toBe(initialZ2mConfig(usbNet!));
    expect(readFileSync(file, "utf8")).toContain("network_key: GENERATE");
    expect(readFileSync(file, "utf8")).toContain(
      "availability:\n  enabled: true",
    );

    writeFileSync(file, "version: 5\nadvanced:\n  network_key: [1, 2, 3]\n");
    await ensureZ2mFiles(dir, usbNet!);
    expect(readFileSync(file, "utf8")).toContain("network_key: [1, 2, 3]");
  });

  it("generates a web interface token once and keeps it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "skz-"));
    const first = await ensureZ2mFiles(dir, usbNet!);
    expect(first.frontendToken).toMatch(/^[0-9a-f]{32}$/);
    expect(await ensureZ2mFiles(dir, usbNet!)).toEqual(first);
    const other = await ensureZ2mFiles(dir, esposNet!);
    expect(other.frontendToken).not.toBe(first.frontendToken);
  });
});

describe("mqttServer", () => {
  it("uses the managed broker on loopback by default", () => {
    expect(mqttServer(applyDefaults({ brokerPort: 1884 }))).toBe(
      "mqtt://127.0.0.1:1884",
    );
  });

  it("uses the configured broker when containers are not managed", () => {
    expect(
      mqttServer(
        applyDefaults({
          manageContainers: false,
          brokerUrl: "mqtt://broker.local:1883",
        }),
      ),
    ).toBe("mqtt://broker.local:1883");
  });
});

describe("redactUrl", () => {
  it("shows only the scheme and host", () => {
    expect(redactUrl("mqtt://user:secret@broker.local:1883")).toBe(
      "mqtt://broker.local:1883",
    );
    expect(redactUrl("mqtt://token@broker.local")).toBe("mqtt://broker.local");
    expect(redactUrl("wss://broker.example/mqtt?token=secret#x")).toBe(
      "wss://broker.example",
    );
    expect(redactUrl("mqtt://broker.local:1883")).toBe(
      "mqtt://broker.local:1883",
    );
  });

  it("never echoes a URL it cannot parse", () => {
    for (const url of ["user:secret@broker", "mqtt://[bad", ""]) {
      expect(redactUrl(url)).toBe("the configured MQTT broker");
    }
  });
});

describe("isCharacterDevice", () => {
  it.skipIf(process.platform === "win32")("accepts a device node", () => {
    expect(isCharacterDevice("/dev/null")).toBe(true);
  });

  it("refuses a directory, a plain file and a missing path", () => {
    const dir = mkdtempSync(join(tmpdir(), "zigbee-chardev-"));
    const file = join(dir, "stick");
    writeFileSync(file, "");
    expect(isCharacterDevice(dir)).toBe(false);
    expect(isCharacterDevice(file)).toBe(false);
    expect(isCharacterDevice(join(dir, "missing"))).toBe(false);
  });
});

describe("exitCheckNeeded", () => {
  it("asks about a running or failed network that is not online", () => {
    for (const phase of ["running", "error"]) {
      expect(exitCheckNeeded(phase, false)).toBe(true);
      expect(exitCheckNeeded(phase, undefined)).toBe(true);
      expect(exitCheckNeeded(phase, true)).toBe(false);
    }
    for (const phase of ["starting", "waiting", "disabled"]) {
      expect(exitCheckNeeded(phase, false)).toBe(false);
    }
  });
});

describe("exitRetryDelayMs", () => {
  const INTERVAL = 30_000;

  it("retries the first failure on the next check", () => {
    expect(exitRetryDelayMs(1, INTERVAL)).toBe(0);
  });

  it("doubles the wait per failure", () => {
    expect(exitRetryDelayMs(2, INTERVAL)).toBe(60_000);
    expect(exitRetryDelayMs(3, INTERVAL)).toBe(120_000);
    expect(exitRetryDelayMs(5, INTERVAL)).toBe(480_000);
  });

  it("keeps the wait plus one check interval within the cap", () => {
    for (const failures of [6, 7, 50]) {
      const delay = exitRetryDelayMs(failures, INTERVAL);
      expect(delay).toBe(MAX_EXIT_RETRY_MS - INTERVAL);
      expect(delay + INTERVAL).toBeLessThanOrEqual(MAX_EXIT_RETRY_MS);
    }
  });
});

describe("nextRetryAt", () => {
  const INTERVAL = 30_000;

  it("counts the back-off from the start of the failed attempt", () => {
    const start = 1_000_000;
    expect(nextRetryAt(start, 1, INTERVAL)).toBe(start);
    expect(nextRetryAt(start, 3, INTERVAL)).toBe(start + 120_000);
    expect(nextRetryAt(start, 50, INTERVAL) - start).toBeLessThanOrEqual(
      MAX_EXIT_RETRY_MS - INTERVAL,
    );
  });
});

describe("recreateDeferred", () => {
  const NOW = 1_000_000;

  it("holds exited and stuck recreates until the back-off ends", () => {
    for (const reason of ["exited", "stuck"] as const) {
      expect(recreateDeferred(reason, NOW, NOW + 1)).toBe(true);
      expect(recreateDeferred(reason, NOW, NOW)).toBe(false);
      expect(recreateDeferred(reason, NOW, undefined)).toBe(false);
    }
  });

  it("never holds a replugged stick", () => {
    expect(recreateDeferred("pluggedIn", NOW, NOW + 60_000)).toBe(false);
  });
});

describe("recoveryEstablished", () => {
  it("ends the back-off only when Zigbee2MQTT is online", () => {
    expect(recoveryEstablished(true)).toBe(true);
    expect(recoveryEstablished(false)).toBe(false);
    expect(recoveryEstablished(undefined)).toBe(false);
  });
});

describe("containerGone", () => {
  it("is true for a stopped or removed container only", () => {
    expect(containerGone("stopped")).toBe(true);
    expect(containerGone("missing")).toBe(true);
    expect(containerGone("running")).toBe(false);
    expect(containerGone("no-runtime")).toBe(false);
  });
});

describe("usbCoordinatorProblem", () => {
  it("accepts a stick Signal K can see", () => {
    expect(usbCoordinatorProblem(USB, true, true)).toBeUndefined();
    // The host probe could not run, but the stick is right here.
    expect(usbCoordinatorProblem(USB, undefined, true)).toBeUndefined();
  });

  it("reports a stick that is not plugged in", () => {
    expect(usbCoordinatorProblem(USB, false, false)).toMatch(
      /is not plugged in/,
    );
  });

  it("accepts a stick only the host sees", () => {
    expect(usbCoordinatorProblem(USB, true, false)).toBeUndefined();
    expect(usbCoordinatorProblem("/dev/ttyACM0", true, false)).toBeUndefined();
  });

  it("points at the rescan for a path signalk-container does not pass", () => {
    const problem = usbCoordinatorProblem("/dev/zigbee", true, false);
    expect(problem).toMatch(
      /plugged in, but the Signal K container cannot see it/,
    );
    expect(problem).toContain("signalk hardware rescan");
  });

  it("names both causes when the host could not be probed", () => {
    const problem = usbCoordinatorProblem(USB, undefined, false);
    expect(problem).toMatch(/unplugged, or not passed to its container/);
    expect(problem).toContain("signalk hardware rescan");
  });
});

describe("enumPathsFile", () => {
  it("keeps the paths across instances", () => {
    const dir = mkdtempSync(join(tmpdir(), "skz-"));
    expect(enumPathsFile(dir).load()).toEqual([]);
    enumPathsFile(dir).save(["b.path", "a.path"]);
    expect(enumPathsFile(dir).load()).toEqual(["a.path", "b.path"]);
  });

  it("reads a broken file as no paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "skz-"));
    writeFileSync(join(dir, "enum-paths.json"), "{not json");
    expect(enumPathsFile(dir).load()).toEqual([]);
    writeFileSync(join(dir, "enum-paths.json"), '{"a": 1}');
    expect(enumPathsFile(dir).load()).toEqual([]);
    writeFileSync(join(dir, "enum-paths.json"), '["a.path", 3]');
    expect(enumPathsFile(dir).load()).toEqual(["a.path"]);
  });
});
