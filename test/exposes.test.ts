import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  camelSegment,
  deviceMappings,
  devicePath,
  exposeMapping,
  flattenExposes,
  type Expose,
  type PathMapping,
  type Z2mDevice,
} from "../src/exposes.js";

const snzb02d = JSON.parse(
  readFileSync(
    new URL("./fixtures/snzb02d-exposes.json", import.meta.url),
    "utf8",
  ),
) as { exposes: Expose[] };

/** Zigbee2MQTT appends link quality to every device's exposes. */
const LINKQUALITY: Expose = {
  type: "numeric",
  name: "linkquality",
  property: "linkquality",
  access: 1,
  unit: "lqi",
  category: "diagnostic",
};

const device: Z2mDevice = {
  ieee_address: "0x00124B0029FD1234",
  friendly_name: "Salon Klima",
  type: "EndDevice",
  definition: {
    model: "SNZB-02D",
    vendor: "SONOFF",
    exposes: [...snzb02d.exposes, LINKQUALITY],
  },
};

function byProperty(property: string) {
  const mapping = deviceMappings(device, "environment.inside.saloon").find(
    (m) => m.property === property,
  );
  if (mapping === undefined) throw new Error(`no mapping for ${property}`);
  return mapping;
}

describe("camelSegment", () => {
  it("camel-cases and transliterates", () => {
    expect(camelSegment("Kühlschrank links")).toBe("kuehlschrankLinks");
    expect(camelSegment("Salon Klima")).toBe("salonKlima");
    expect(camelSegment("0x00124b0029fd1234")).toBe("0x00124b0029fd1234");
    expect(camelSegment("bilge/aft-sensor")).toBe("bilgeAftSensor");
    expect(camelSegment("…")).toBe("unnamed");
  });

  it("treats a word in capitals as a plain word", () => {
    expect(camelSegment("TEMP_internal")).toBe("tempInternal");
    expect(camelSegment("Salon LED strip")).toBe("salonLedStrip");
    expect(camelSegment("SNZB-02D")).toBe("snzb02d");
    expect(camelSegment("LivingRoom")).toBe("livingRoom");
    expect(camelSegment("state_L1")).toBe("stateL1");
  });
});

describe("devicePath", () => {
  it("fills every placeholder", () => {
    expect(devicePath("zigbee.{network}.{name}", "flybridge", device)).toBe(
      "zigbee.flybridge.salonKlima",
    );
    expect(devicePath("sensors.{ieee}", "main", device)).toBe(
      "sensors.0x00124b0029fd1234",
    );
  });
});

describe("flattenExposes", () => {
  it("descends into composite features", () => {
    const leaves = flattenExposes([
      {
        type: "switch",
        features: [
          { type: "binary", property: "state_l1", access: 7 },
          { type: "binary", property: "state_l2", access: 7 },
        ],
      },
      { type: "list", property: "schedule" },
      {
        type: "composite",
        property: "color",
        features: [
          { type: "numeric", property: "x", access: 7 },
          { type: "numeric", property: "y", access: 7 },
        ],
      },
    ]);
    expect(leaves.map((l) => l.property)).toEqual(["state_l1", "state_l2"]);
  });
});

describe("SNZB-02D", () => {
  it("maps every reported property under the base path", () => {
    expect(
      deviceMappings(device, "environment.inside.saloon").map((m) => m.path),
    ).toEqual([
      "environment.inside.saloon.battery",
      "environment.inside.saloon.temperature",
      "environment.inside.saloon.relativeHumidity",
      "environment.inside.saloon.comfortTemperatureMin",
      "environment.inside.saloon.comfortTemperatureMax",
      "environment.inside.saloon.comfortHumidityMin",
      "environment.inside.saloon.comfortHumidityMax",
      "environment.inside.saloon.temperatureUnits",
      "environment.inside.saloon.temperatureCalibration",
      "environment.inside.saloon.humidityCalibration",
      "environment.inside.saloon.linkQuality",
    ]);
  });

  it("declares every path never stale, for every server with stale detection", () => {
    for (const { meta } of deviceMappings(
      device,
      "environment.inside.saloon",
    )) {
      expect(meta).toMatchObject({ updateContract: "event", timeout: 0 });
    }
  });

  it("converts readings to SI", () => {
    expect(byProperty("temperature").toSk(21.3)).toBeCloseTo(294.45, 6);
    expect(byProperty("temperature").meta.units).toBe("K");
    expect(byProperty("humidity").toSk(55.2)).toBeCloseTo(0.552, 6);
    // Exact, without float noise from the scaling.
    expect(byProperty("humidity").toSk(57.1)).toBe(0.571);
    expect(byProperty("temperature").toSk(31.2)).toBe(304.35);
    expect(byProperty("humidity").meta.units).toBe("ratio");
    expect(byProperty("battery").toSk(100)).toBe(1);
  });

  it("treats calibration as a difference, not a reading", () => {
    const calibration = byProperty("temperature_calibration");
    expect(calibration.toSk(-1.5)).toBe(-1.5);
    expect(calibration.fromSk(0.5)).toBe(0.5);
    expect(byProperty("humidity_calibration").toSk(5)).toBeCloseTo(0.05, 6);
  });

  it("round-trips writable settings back to Zigbee2MQTT units", () => {
    const comfort = byProperty("comfort_temperature_max");
    expect(comfort.writable).toBe(true);
    expect(comfort.fromSk(299.15)).toBe(26);
    expect(byProperty("temperature").writable).toBe(false);
  });

  it("validates enum PUTs", () => {
    const units = byProperty("temperature_units");
    expect(units.fromSk("fahrenheit")).toBe("fahrenheit");
    expect(() => units.fromSk("kelvin")).toThrow(/celsius, fahrenheit/);
  });

  it("lists an enum's values in the metadata", () => {
    expect(byProperty("temperature_units").meta.enum).toEqual([
      "celsius",
      "fahrenheit",
    ]);
    expect(byProperty("temperature").meta.enum).toBeUndefined();
    // Signal K's enum holds names; numbers would need an id/name pair.
    const numeric = exposeMapping(
      { type: "enum", property: "level", access: 3, values: [1, 2] },
      "x",
    );
    expect(numeric.meta.enum).toBeUndefined();
    const empty = exposeMapping(
      { type: "enum", property: "mode", access: 3, values: [] },
      "x",
    );
    expect(empty.meta.enum).toBeUndefined();
  });

  it("passes units without an SI counterpart through", () => {
    const illuminance = exposeMapping(
      { type: "numeric", property: "illuminance", access: 1, unit: "lx" },
      "environment.inside.saloon",
    );
    expect(illuminance.toSk(120)).toBe(120);
    expect(illuminance.meta.units).toBe("lx");
    expect(illuminance.meta.renderer).toBeUndefined();
  });

  it("reports link quality as a share of the best link", () => {
    const lqi = byProperty("linkquality");
    expect(lqi.toSk(255)).toBe(1);
    expect(lqi.toSk(51)).toBe(0.2);
    expect(lqi.toSk(0)).toBe(0);
    expect(lqi.meta.units).toBe("ratio");
  });

  it("draws link quality as a meter that turns yellow, then red", () => {
    expect(byProperty("linkquality").meta.renderer).toEqual({
      name: "Meter",
      options: { low: 0.2, high: 0.4, optimum: 1, precision: 0 },
    });
    // A plain ratio keeps the Data Browser's default meter.
    expect(byProperty("battery").meta.renderer).toBeUndefined();
  });

  it("drops non-numeric samples of numeric properties", () => {
    expect(byProperty("temperature").toSk(null)).toBeUndefined();
    expect(byProperty("temperature").toSk("21")).toBeUndefined();
  });
});

describe("binary exposes", () => {
  const relay = exposeMapping(
    {
      type: "binary",
      property: "state",
      access: 7,
      value_on: "ON",
      value_off: "OFF",
    },
    "electrical.switches.anchorLight",
  );

  it("maps ON/OFF to booleans and back", () => {
    expect(relay.path).toBe("electrical.switches.anchorLight.state");
    expect(relay.toSk("ON")).toBe(true);
    expect(relay.toSk("OFF")).toBe(false);
    expect(relay.toSk("TOGGLE")).toBeUndefined();
    expect(relay.fromSk(true)).toBe("ON");
    expect(relay.fromSk(0)).toBe("OFF");
    expect(() => relay.fromSk("maybe")).toThrow();
  });
});

it("maps set-only properties as PUT targets", () => {
  const mappings = deviceMappings(
    {
      ...device,
      definition: {
        exposes: [
          {
            type: "enum",
            property: "identify",
            access: 2,
            values: ["identify"],
          },
          {
            type: "binary",
            property: "siren_on",
            label: "Siren on",
            access: 2,
            value_on: "ON",
            value_off: "OFF",
          },
        ],
      },
    },
    "x",
  );
  expect(mappings.map((m) => [m.path, m.writable])).toEqual([
    ["x.identify", true],
    ["x.sirenOn", true],
  ]);
  const [identify, siren] = mappings as [PathMapping, PathMapping];
  expect(identify.fromSk("identify")).toBe("identify");
  expect(() => identify.fromSk(true)).toThrow();
  expect(siren.fromSk(1)).toBe("ON");
  expect(siren.fromSk(false)).toBe("OFF");
  expect(siren.toSk("OFF")).toBe(false);
});

it("leaves out commands that reset, restart, calibrate or clear a device", () => {
  const command = (property: string): Expose => ({
    type: "binary",
    property,
    access: 2,
    value_on: "ON",
    value_off: "OFF",
  });
  const mappings = deviceMappings(
    {
      ...device,
      definition: {
        exposes: [
          command("factory_reset"),
          command("restart_device"),
          command("reset_energy_meters"),
          command("limits_calibration"),
          command("clear_metering"),
          command("resetEnergy"),
          command("reboot"),
          // Whole words only: a preset is no reset, a clearance no clear.
          command("preset"),
          command("clearance"),
          // Reported settings keep their path, whatever the name.
          { type: "numeric", property: "temperature_calibration", access: 7 },
        ],
      },
    },
    "x",
  );
  expect(mappings.map((m) => m.path)).toEqual([
    "x.preset",
    "x.clearance",
    "x.temperatureCalibration",
  ]);
});

it("gives a shared path to the reported value over a command", () => {
  const command: Expose = {
    type: "numeric",
    property: "relative_humidity",
    access: 2,
  };
  const reported: Expose = {
    type: "numeric",
    property: "humidity",
    access: 1,
    unit: "%",
  };
  for (const exposes of [
    [command, reported],
    [reported, command],
  ]) {
    const mappings = deviceMappings(
      { ...device, definition: { exposes } },
      "x",
    );
    expect(mappings).toHaveLength(1);
    expect(mappings[0]).toMatchObject({
      property: "humidity",
      path: "x.relativeHumidity",
      writable: false,
    });
  }
});

it("keeps the first reported value of a path", () => {
  // MAZDA TR-M2Z lists system_mode twice: settable, then read-only.
  const settable: Expose = {
    type: "enum",
    property: "system_mode",
    access: 3,
    values: ["heat"],
  };
  const readOnly: Expose = { ...settable, access: 1 };
  const first = (exposes: Expose[]) =>
    deviceMappings({ ...device, definition: { exposes } }, "x");
  expect(first([settable, readOnly]).map((m) => m.writable)).toEqual([true]);
  expect(first([readOnly, settable]).map((m) => m.writable)).toEqual([false]);
});

it("skips properties that are neither reported nor settable", () => {
  const mappings = deviceMappings(
    {
      ...device,
      definition: {
        // Get without state: Zigbee2MQTT never sends this.
        exposes: [{ type: "numeric", property: "hidden", access: 4 }],
      },
    },
    "x",
  );
  expect(mappings).toEqual([]);
});
