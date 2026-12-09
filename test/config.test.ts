import { describe, expect, it } from "vitest";
import {
  applyDefaults,
  isSerialDirectory,
  validate,
  Z2M_ESPOS_DEFAULT_TAG,
  Z2M_ESPOS_IMAGE,
  Z2M_OFFICIAL_DEFAULT_TAG,
  Z2M_OFFICIAL_IMAGE,
  z2mImage,
} from "../src/config.js";

const USB =
  "/dev/serial/by-id/usb-Itead_Sonoff_Zigbee_3.0_USB_Dongle_Plus_V2_x-if00-port0";

describe("applyDefaults", () => {
  it("fills an empty config", () => {
    expect(applyDefaults({})).toEqual({
      manageContainers: true,
      brokerUrl: "",
      brokerPort: 1883,
      mosquittoTag: "2.0.22",
      pathTemplate: "zigbee.{network}.{name}",
      otaBlockDelay: 50,
      networks: [],
      devices: [],
    });
  });

  it("keeps the OTA block delay within what Zigbee2MQTT accepts", () => {
    expect(applyDefaults({ otaBlockDelay: 250 }).otaBlockDelay).toBe(250);
    expect(applyDefaults({ otaBlockDelay: 10 }).otaBlockDelay).toBe(50);
    expect(applyDefaults({ otaBlockDelay: 60000 }).otaBlockDelay).toBe(5000);
    expect(applyDefaults({ otaBlockDelay: 300.4 }).otaBlockDelay).toBe(300);
    expect(applyDefaults({ otaBlockDelay: "fast" }).otaBlockDelay).toBe(50);
  });

  it("gives each network its own default frontend port", () => {
    const settings = applyDefaults({
      networks: [
        { serialPort: USB },
        { coordinator: "espos", esposAddress: "10.0.0.5" },
      ],
    });
    expect(settings.networks.map((n) => [n.id, n.frontendPort])).toEqual([
      ["main", 8099],
      ["net2", 8100],
    ]);
  });

  it("forces zboss for espOS coordinators", () => {
    const [net] = applyDefaults({
      networks: [{ coordinator: "espos", adapter: "ember", esposAddress: "x" }],
    }).networks;
    expect(net?.adapter).toBe("zboss");
  });

  it("normalises device overrides", () => {
    expect(
      applyDefaults({
        devices: [
          { ieeeAddress: "0x00124B0029FD1234", basePath: "a.b" },
          { basePath: "c" },
        ],
      }).devices,
    ).toEqual([
      { ieeeAddress: "0x00124b0029fd1234", basePath: "a.b", enabled: true },
    ]);
  });
});

describe("z2mImage", () => {
  it("picks the image by coordinator kind unless overridden", () => {
    const [usb, espos, custom] = applyDefaults({
      networks: [
        { serialPort: USB },
        { coordinator: "espos", esposAddress: "x" },
        { coordinator: "espos", esposAddress: "y", image: Z2M_OFFICIAL_IMAGE },
      ],
    }).networks;
    expect(z2mImage(usb!)).toEqual({
      image: Z2M_OFFICIAL_IMAGE,
      tag: Z2M_OFFICIAL_DEFAULT_TAG,
    });
    expect(z2mImage(espos!)).toEqual({
      image: Z2M_ESPOS_IMAGE,
      tag: Z2M_ESPOS_DEFAULT_TAG,
    });
    expect(Z2M_ESPOS_DEFAULT_TAG).toMatch(/^sha-[0-9a-f]{7}$/);
    expect(z2mImage(custom!)).toEqual({
      image: Z2M_OFFICIAL_IMAGE,
      tag: Z2M_OFFICIAL_DEFAULT_TAG,
    });
  });
});

describe("isSerialDirectory", () => {
  it("matches the udev link directories only", () => {
    for (const path of [
      "/dev/serial",
      "/dev/serial/",
      "/dev/serial/by-id",
      "/dev/serial/by-id/",
      "/dev/serial/by-path/",
      "/dev/serial/by-id/.",
      "/dev/serial//by-id",
      "/dev/serial/by-id/x/..",
    ]) {
      expect(isSerialDirectory(path)).toBe(true);
    }
    for (const path of [
      "/dev/serial/by-id/usb-stick-if00-port0",
      "/dev/ttyUSB0",
      "/dev/serial/by-uuid",
    ]) {
      expect(isSerialDirectory(path)).toBe(false);
    }
  });
});

describe("validate", () => {
  it("needs a broker URL when containers are not managed", () => {
    for (const brokerUrl of [
      "",
      "192.168.1.10:1883",
      "http://broker",
      "mqtt://user:secret@[::1",
      "mqtt://:1883",
    ]) {
      expect(
        validate(applyDefaults({ manageContainers: false, brokerUrl })),
      ).toEqual([
        "Without managed containers the plugin needs the URL of the MQTT broker, e.g. mqtt://192.168.1.10:1883.",
      ]);
    }
    for (const brokerUrl of [
      "mqtt://127.0.0.1:1883",
      "mqtts://user:pw@broker.local:8883",
      "ws://broker:9001",
      "wss://broker.example/mqtt?token=abc",
      "mqtt://[::1]:1883",
    ]) {
      expect(
        validate(applyDefaults({ manageContainers: false, brokerUrl })),
      ).toEqual([]);
    }
  });

  it("skips coordinator and port checks for an external Zigbee2MQTT", () => {
    expect(
      validate(
        applyDefaults({
          manageContainers: false,
          brokerUrl: "mqtt://127.0.0.1:1883",
          networks: [
            { id: "freezer", coordinator: "espos", frontendPort: 1883 },
            { id: "main" },
          ],
        }),
      ),
    ).toEqual([]);
  });

  it("accepts a USB and an espOS network side by side", () => {
    expect(
      validate(
        applyDefaults({
          networks: [
            { serialPort: USB },
            { coordinator: "espos", esposAddress: "zb-gw" },
          ],
        }),
      ),
    ).toEqual([]);
  });

  it("reports every unusable setting", () => {
    const problems = validate(
      applyDefaults({
        networks: [
          { id: "Main", serialPort: "COM3" },
          { id: "Main", coordinator: "espos", frontendPort: 1883 },
        ],
      }),
    );
    expect(problems).toEqual([
      'Network id "Main" must be lowercase letters, digits and dashes.',
      'Network "Main" needs the serial port of its USB coordinator.',
      'Network id "Main" must be lowercase letters, digits and dashes.',
      'Network id "Main" is used twice.',
      'Network "Main" uses port 1883, which the broker already uses.',
      'Network "Main" needs the address or mDNS name of its espOS coordinator.',
    ]);
  });

  it("refuses the by-id directory for the stick", () => {
    for (const serialPort of [
      "/dev/serial/by-id",
      "/dev/serial/by-id/",
      "/dev/serial/by-path",
      "/dev/serial",
      "/dev/serial/by-id/.",
    ]) {
      expect(
        validate(applyDefaults({ networks: [{ id: "main", serialPort }] })),
      ).toEqual([
        `Network "main": ${serialPort} is a directory; choose the stick's link inside it.`,
      ]);
    }
    expect(
      validate(applyDefaults({ networks: [{ id: "main", serialPort: USB }] })),
    ).toEqual([]);
  });

  it("ignores disabled networks beyond their id", () => {
    expect(validate(applyDefaults({ networks: [{ enabled: false }] }))).toEqual(
      [],
    );
  });
});
