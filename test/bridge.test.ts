import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionResult } from "@signalk/server-api";
import {
  BridgeRequestError,
  availabilityEnabled,
  availabilityState,
  logText,
  pairingEnd,
  RECENT_MS,
  secondsUntil,
  unstableNote,
  ZigbeeBridge,
  type BridgeApp,
  type MqttClientLike,
} from "../src/bridge.js";
import type { Expose } from "../src/exposes.js";

const snzb02d = JSON.parse(
  readFileSync(
    new URL("./fixtures/snzb02d-exposes.json", import.meta.url),
    "utf8",
  ),
) as { exposes: Expose[] };

const BASE = "zigbee2mqtt-main";

class FakeMqtt extends EventEmitter implements MqttClientLike {
  subscribed: string[] = [];
  published: { topic: string; message: string }[] = [];
  failPublish = false;

  subscribe(topic: string | string[], callback?: (err?: Error | null) => void) {
    this.subscribed.push(...(Array.isArray(topic) ? topic : [topic]));
    callback?.(null);
    return this;
  }

  publish(
    topic: string,
    message: string,
    _opts: { qos: 0 | 1 },
    callback?: (err?: Error) => void,
  ) {
    this.published.push({ topic, message });
    callback?.(this.failPublish ? new Error("broker gone") : undefined);
    return this;
  }

  end(_force?: boolean, callback?: () => void) {
    callback?.();
    return this;
  }

  deliver(topic: string, body: unknown) {
    this.emit("message", topic, Buffer.from(JSON.stringify(body)));
  }
}

type PutCallback = (
  context: string,
  path: string,
  value: unknown,
  callback: (result: ActionResult) => void,
) => ActionResult;

class FakeApp implements BridgeApp {
  deltas: { updates: Record<string, unknown>[] }[] = [];
  errors: string[] = [];
  puts = new Map<string, PutCallback>();
  debug() {}
  error(msg: string) {
    this.errors.push(msg);
  }
  handleMessage(_id: string, delta: object) {
    this.deltas.push(delta as { updates: Record<string, unknown>[] });
  }
  registerPutHandler(_context: string, path: string, callback: PutCallback) {
    this.puts.set(path, callback);
  }
  values(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const delta of this.deltas) {
      for (const update of delta.updates) {
        for (const v of (update.values ?? []) as {
          path: string;
          value: unknown;
        }[]) {
          out[v.path] = v.value;
        }
      }
    }
    return out;
  }
}

function sensor(name: string, ieee = "0x00124b0029fd1234") {
  return {
    ieee_address: ieee,
    friendly_name: name,
    type: "EndDevice",
    supported: true,
    definition: {
      model: "SNZB-02D",
      vendor: "SONOFF",
      exposes: snzb02d.exposes,
    },
  };
}

// A Tuya TS0044 four-button switch, reduced to what the tests read.
function button(name: string) {
  return {
    ieee_address: "0xa4c1383664e97c38",
    friendly_name: name,
    type: "EndDevice",
    supported: true,
    definition: {
      model: "TS0044_2",
      vendor: "Tuya",
      exposes: [
        {
          type: "enum",
          name: "action",
          property: "action",
          access: 1,
          values: ["1_single", "1_double"],
          label: "Action",
        },
        {
          type: "numeric",
          name: "action_group",
          property: "action_group",
          access: 1,
          label: "Action group",
        },
        {
          type: "numeric",
          name: "battery",
          property: "battery",
          access: 1,
          unit: "%",
          value_min: 0,
          value_max: 100,
          label: "Battery",
        },
      ],
    },
  };
}

const COORDINATOR = {
  ieee_address: "0x0000",
  friendly_name: "Coordinator",
  type: "Coordinator",
};

describe("ZigbeeBridge", () => {
  let app: FakeApp;
  let mqtt: FakeMqtt;
  let bridge: ZigbeeBridge;

  function makeBridge(
    overrides: {
      ieeeAddress: string;
      basePath: string;
      enabled: boolean;
    }[] = [],
    requestTimeoutMs?: number,
  ) {
    bridge = new ZigbeeBridge(app, {
      url: "mqtt://127.0.0.1:1883",
      networks: [{ id: "main", baseTopic: BASE }],
      pathTemplate: "zigbee.{network}.{name}",
      overrides,
      connect: () => mqtt,
      requestTimeoutMs,
    });
    bridge.start();
    mqtt.emit("connect");
  }

  beforeEach(() => {
    app = new FakeApp();
    mqtt = new FakeMqtt();
  });

  it("subscribes to every network's topics", () => {
    makeBridge();
    expect(mqtt.subscribed).toEqual([`${BASE}/#`]);
    expect(bridge.isConnected).toBe(true);
  });

  it("maps device state to Signal K values with meta", () => {
    makeBridge();
    mqtt.deliver(`${BASE}/bridge/devices`, [
      COORDINATOR,
      sensor("Salon Klima"),
    ]);
    mqtt.deliver(`${BASE}/Salon Klima`, {
      battery: 100,
      humidity: 55.2,
      temperature: 21.3,
      linkquality: 120,
    });

    const values = app.values();
    expect(values["zigbee.main.salonKlima.temperature"]).toBeCloseTo(294.45, 6);
    expect(values["zigbee.main.salonKlima.relativeHumidity"]).toBeCloseTo(
      0.552,
      6,
    );
    expect(values["zigbee.main.salonKlima.battery"]).toBe(1);

    const metaUpdate = app.deltas[0]!.updates[0]!;
    expect(metaUpdate.$source).toBe("signalk-zigbee.main");
    expect(metaUpdate.meta).toContainEqual({
      path: "zigbee.main.salonKlima.temperature",
      value: {
        displayName: "Temperature",
        description: "Measured temperature value",
        units: "K",
        updateContract: "event",
        timeout: 0,
      },
    });
  });

  it("uses a per-device base path", () => {
    makeBridge([
      {
        ieeeAddress: "0x00124b0029fd1234",
        basePath: "environment.inside.saloon",
        enabled: true,
      },
    ]);
    mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon Klima")]);
    mqtt.deliver(`${BASE}/Salon Klima`, { temperature: 20 });
    expect(app.values()).toEqual({
      "environment.inside.saloon.temperature": 293.15,
    });
  });

  it("follows a rename in Zigbee2MQTT", () => {
    makeBridge();
    mqtt.deliver(`${BASE}/bridge/devices`, [sensor("0x00124b0029fd1234")]);
    mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Cockpit")]);
    mqtt.deliver(`${BASE}/0x00124b0029fd1234`, { temperature: 1 });
    mqtt.deliver(`${BASE}/Cockpit`, { temperature: 20 });
    const values = app.values();
    expect(values["zigbee.main.cockpit.temperature"]).toBeCloseTo(293.15, 6);
    // The old name's paths are emptied, not left with their last value.
    const old = Object.entries(values).filter(([path]) =>
      path.startsWith("zigbee.main.0x00124b0029fd1234."),
    );
    expect(old.length).toBeGreaterThan(0);
    expect(old.every(([, value]) => value === null)).toBe(true);
    expect(
      Object.keys(values).filter((p) => p.startsWith("zigbee.main.cockpit.")),
    ).toEqual(["zigbee.main.cockpit.temperature"]);
    expect(bridge.status()[0]!.devices.map((d) => d.basePath)).toEqual([
      "zigbee.main.cockpit",
    ]);
  });

  it("ignores disabled devices, coordinator and non-state topics", () => {
    makeBridge([
      { ieeeAddress: "0x00124b0029fd1234", basePath: "", enabled: false },
    ]);
    mqtt.deliver(`${BASE}/bridge/devices`, [COORDINATOR, sensor("Salon")]);
    mqtt.deliver(`${BASE}/Salon`, { temperature: 20 });
    mqtt.deliver(`${BASE}/Salon/availability`, { state: "online" });
    mqtt.deliver(`${BASE}/bridge/logging`, { message: "hi" });
    expect(app.values()).toEqual({});
  });

  it("refuses a path two devices would share", () => {
    makeBridge();
    mqtt.deliver(`${BASE}/bridge/devices`, [
      sensor("salon"),
      sensor("Salon", "0x00124b0029fd9999"),
    ]);
    expect(app.errors[0]).toMatch(/claimed by both salon and Salon/);
    expect(bridge.status()[0]!.devices[1]!.paths).toEqual([]);
  });

  it("tracks Zigbee2MQTT's bridge state", () => {
    makeBridge();
    expect(bridge.status()[0]!.online).toBeUndefined();
    mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
    expect(bridge.status()[0]!.online).toBe(true);
    mqtt.emit("message", `${BASE}/bridge/state`, Buffer.from("offline"));
    expect(bridge.status()[0]!.online).toBe(false);
  });

  describe("when Zigbee2MQTT is unsteady", () => {
    // As Zigbee2MQTT's logger sends it: the namespace leads the text.
    const LOST = {
      level: "error",
      message: "z2m: Adapter disconnected, stopping",
    };

    afterEach(() => {
      vi.useRealTimers();
    });

    it("fails a bridge request at once while Zigbee2MQTT is offline", async () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      mqtt.deliver(`${BASE}/bridge/logging`, LOST);
      mqtt.deliver(`${BASE}/bridge/state`, { state: "offline" });
      const err = (await bridge
        .permitJoin("main", 254)
        .catch((e: unknown) => e)) as BridgeRequestError;
      expect(err).toBeInstanceOf(BridgeRequestError);
      expect(err.statusCode).toBe(503);
      expect(err.message).toBe(
        "Zigbee2MQTT is offline (last error: z2m: Adapter disconnected, stopping)",
      );
      expect(mqtt.published).toHaveLength(0);
    });

    it("counts restarts, lost coordinators and the last error", () => {
      makeBridge();
      // A retained offline state says nothing about when it went.
      mqtt.deliver(`${BASE}/bridge/state`, { state: "offline" });
      expect(bridge.status()[0]!.offlineSince).toBeUndefined();
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      for (let i = 0; i < 2; i++) {
        mqtt.deliver(`${BASE}/bridge/logging`, LOST);
        mqtt.deliver(`${BASE}/bridge/state`, { state: "offline" });
        expect(bridge.status()[0]!.offlineSince).toMatch(/^\d{4}-/);
        mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      }
      // Neither other levels nor stray payloads count.
      mqtt.deliver(`${BASE}/bridge/logging`, { level: "info", message: "hi" });
      mqtt.emit("message", `${BASE}/bridge/logging`, Buffer.from("garbage"));
      const s = bridge.status()[0]!;
      // The first online follows a retained offline, which is no restart.
      expect(s.recentRestarts).toBe(2);
      expect(s.recentAdapterDisconnects).toBe(2);
      expect(s.offlineSince).toBeUndefined();
      expect(s.offlineReason?.message).toBe(
        "z2m: Adapter disconnected, stopping",
      );
      expect(s.offlineReason?.at).toMatch(/^\d{4}-/);
    });

    it("does not count the retained online state after an MQTT reconnect", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      mqtt.emit("close");
      mqtt.emit("connect");
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      expect(bridge.status()[0]!.recentRestarts).toBe(0);
    });

    it("does not give an old error as the reason for going offline", async () => {
      vi.useFakeTimers();
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      mqtt.deliver(`${BASE}/bridge/logging`, {
        level: "error",
        message:
          "zh:zboss:driv: ==> Error: Error on command APSDE_DATA_REQ(769)",
      });
      vi.advanceTimersByTime(11_000);
      mqtt.deliver(`${BASE}/bridge/state`, { state: "offline" });
      expect(bridge.status()[0]!.offlineReason).toBeUndefined();
      const err = (await bridge
        .permitJoin("main", 254)
        .catch((e: unknown) => e)) as BridgeRequestError;
      expect(err.message).toBe("Zigbee2MQTT is offline");
    });

    it("fails a waiting request when Zigbee2MQTT goes offline", async () => {
      makeBridge([], 60_000);
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      const opened = bridge.permitJoin("main", 254).catch((e: unknown) => e);
      await Promise.resolve();
      mqtt.deliver(`${BASE}/bridge/logging`, LOST);
      mqtt.deliver(`${BASE}/bridge/state`, { state: "offline" });
      const err = (await opened) as BridgeRequestError;
      expect(err.statusCode).toBe(503);
      expect(err.message).toMatch(/Adapter disconnected/);
    });

    it("fails a request waiting for the first bridge state when it is offline", async () => {
      makeBridge([], 60_000);
      const opened = bridge.permitJoin("main", 254).catch((e: unknown) => e);
      await Promise.resolve();
      mqtt.deliver(`${BASE}/bridge/state`, { state: "offline" });
      const err = (await opened) as BridgeRequestError;
      expect(err.statusCode).toBe(503);
      expect(err.message).toBe("Zigbee2MQTT is offline");
    });

    it("forgets the reason when the broker connection drops", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      mqtt.deliver(`${BASE}/bridge/logging`, LOST);
      mqtt.deliver(`${BASE}/bridge/state`, { state: "offline" });
      expect(bridge.status()[0]!.offlineReason).toBeDefined();
      mqtt.emit("close");
      expect(bridge.status()[0]!.offlineReason).toBeUndefined();
    });

    it("does not block requests on an unknown bridge state", async () => {
      makeBridge([], 20);
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      mqtt.emit("message", `${BASE}/bridge/state`, Buffer.alloc(0));
      expect(bridge.status()[0]!.online).toBeUndefined();
      const err = (await bridge
        .permitJoin("main", 254)
        .catch((e: unknown) => e)) as BridgeRequestError;
      expect(mqtt.published.at(-1)!.topic).toBe(
        `${BASE}/bridge/request/permit_join`,
      );
      expect(err.statusCode).toBe(504);
    });

    it("forgets restarts and disconnects after ten minutes", () => {
      vi.useFakeTimers();
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      mqtt.deliver(`${BASE}/bridge/logging`, LOST);
      mqtt.deliver(`${BASE}/bridge/state`, { state: "offline" });
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      vi.advanceTimersByTime(RECENT_MS - 1);
      expect(bridge.status()[0]!.recentRestarts).toBe(1);
      vi.advanceTimersByTime(2);
      const s = bridge.status()[0]!;
      expect(s.recentRestarts).toBe(0);
      expect(s.recentAdapterDisconnects).toBe(0);
    });

    it("reports again once a restart no longer counts, until stopped", async () => {
      vi.useFakeTimers();
      let changes = 0;
      bridge = new ZigbeeBridge(app, {
        url: "mqtt://127.0.0.1:1883",
        networks: [{ id: "main", baseTopic: BASE }],
        pathTemplate: "zigbee.{network}.{name}",
        overrides: [],
        connect: () => mqtt,
        onChange: () => changes++,
      });
      bridge.start();
      mqtt.emit("connect");
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      mqtt.deliver(`${BASE}/bridge/state`, { state: "offline" });
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      const before = changes;
      vi.advanceTimersByTime(RECENT_MS + 1000);
      expect(changes).toBe(before + 1);
      mqtt.deliver(`${BASE}/bridge/state`, { state: "offline" });
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      await bridge.stop();
      const stopped = changes;
      vi.advanceTimersByTime(RECENT_MS + 1000);
      expect(changes).toBe(stopped);
    });
  });

  describe("firmware updates", () => {
    const AVAILABLE = {
      installed_version: 4356,
      latest_version: 4608,
      state: "available",
      latest_release_notes: "Added 5 new alert sounds.",
    };

    function firmware(name = "Salon") {
      return bridge.status()[0]!.devices.find((d) => d.friendlyName === name)
        ?.firmwareUpdate;
    }

    it("shows a pending update from the device's state", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20, update: AVAILABLE });
      expect(firmware()).toEqual({
        state: "available",
        installedVersion: 4356,
        latestVersion: 4608,
        releaseNotes: "Added 5 new alert sounds.",
      });

      mqtt.deliver(`${BASE}/Salon`, {
        update: { ...AVAILABLE, state: "updating", progress: 42.5 },
      });
      expect(firmware()).toMatchObject({ state: "updating", progress: 42.5 });

      // Done: Zigbee2MQTT goes back to idle.
      mqtt.deliver(`${BASE}/Salon`, {
        update: {
          installed_version: 4608,
          latest_version: 4608,
          state: "idle",
        },
      });
      expect(firmware()).toBeUndefined();
    });

    it("keeps it through states without an update block", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon`, { update: AVAILABLE });
      mqtt.deliver(`${BASE}/Salon`, { temperature: 21 });
      expect(firmware()?.state).toBe("available");
    });

    it("takes it from a state that arrived before the device list", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/Salon`, { update: AVAILABLE });
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      expect(firmware()?.state).toBe("available");
    });

    it("takes it from the state of an offline device", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "offline" });
      mqtt.deliver(`${BASE}/Salon`, { update: AVAILABLE });
      expect(firmware()?.state).toBe("available");
    });

    it("forgets it when another device takes the name", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon`, { update: AVAILABLE });
      mqtt.deliver(`${BASE}/bridge/devices`, [
        sensor("Salon", "0x0000000000000b0b"),
      ]);
      expect(firmware()).toBeUndefined();
    });

    it("follows a rename in Zigbee2MQTT's order", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon`, { update: AVAILABLE });
      // The old topic is cleared, the list follows, then the state under
      // the new name, update block included.
      mqtt.emit("message", `${BASE}/Salon`, Buffer.alloc(0));
      expect(firmware()).toBeUndefined();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Cockpit")]);
      mqtt.deliver(`${BASE}/Cockpit`, { update: AVAILABLE });
      expect(firmware("Cockpit")?.state).toBe("available");
    });

    describe("after an MQTT gap", () => {
      const OTHER = "0x0000000000000b0b";

      function gap() {
        makeBridge();
        mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
        mqtt.deliver(`${BASE}/Salon`, { update: AVAILABLE });
        mqtt.emit("close");
        mqtt.emit("connect");
      }

      it("keeps the update of a device that kept its name", () => {
        gap();
        mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
        expect(firmware()?.state).toBe("available");
      });

      it("keeps the update the new owner of a name reported", () => {
        gap();
        mqtt.deliver(`${BASE}/Salon`, {
          update: { ...AVAILABLE, latest_version: 9999 },
        });
        mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon", OTHER)]);
        expect(firmware()?.latestVersion).toBe(9999);
      });

      it("drops an update reported before the first list", () => {
        makeBridge();
        mqtt.deliver(`${BASE}/Salon`, { update: AVAILABLE });
        mqtt.emit("close");
        mqtt.emit("connect");
        // Meanwhile another device took the name; it has no update.
        mqtt.deliver(`${BASE}/Salon`, { temperature: 1 });
        mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon", OTHER)]);
        expect(firmware()).toBeUndefined();
      });

      it("drops the old owner's update when only an offline mark came", () => {
        gap();
        mqtt.deliver(`${BASE}/Salon/availability`, { state: "offline" });
        mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon", OTHER)]);
        expect(firmware()).toBeUndefined();
      });
    });

    it("keeps a bounded number for names that are not devices", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon`, { update: AVAILABLE });
      for (let i = 0; i < 1000; i++) {
        mqtt.deliver(`${BASE}/group${i}`, { update: AVAILABLE });
      }
      expect(firmware()?.state).toBe("available");
      const kept = (
        bridge as unknown as {
          networks: Map<string, { firmware: Map<string, unknown> }>;
        }
      ).networks.get(BASE)!.firmware.size;
      expect(kept).toBeLessThan(1000);
    });

    it("takes an update block it cannot read as no update", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon`, { update: { state: "available" } });
      expect(firmware()).toEqual({ state: "available" });
      mqtt.deliver(`${BASE}/Salon`, { update: { state: "unknown" } });
      expect(firmware()).toBeUndefined();
      mqtt.deliver(`${BASE}/Salon`, { update: AVAILABLE });
      mqtt.deliver(`${BASE}/Salon`, { update: null });
      expect(firmware()).toBeUndefined();
    });

    it("shortens long release notes", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon`, {
        update: { ...AVAILABLE, latest_release_notes: "x".repeat(5000) },
      });
      expect(firmware()?.releaseNotes).toHaveLength(1001);
    });

    it("reports a change of state, not each step of progress", () => {
      let changes = 0;
      bridge = new ZigbeeBridge(app, {
        url: "mqtt://127.0.0.1:1883",
        networks: [{ id: "main", baseTopic: BASE }],
        pathTemplate: "zigbee.{network}.{name}",
        overrides: [],
        connect: () => mqtt,
        onChange: () => changes++,
      });
      bridge.start();
      mqtt.emit("connect");
      // Before the list, the list's own report covers it.
      let before = changes;
      mqtt.deliver(`${BASE}/Salon`, { update: AVAILABLE });
      expect(changes).toBe(before);
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon`, { update: { state: "idle" } });
      before = changes;
      mqtt.deliver(`${BASE}/Salon`, { update: AVAILABLE });
      expect(changes).toBe(before + 1);
      mqtt.deliver(`${BASE}/Salon`, { update: AVAILABLE });
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20 });
      expect(changes).toBe(before + 1);
      mqtt.deliver(`${BASE}/Salon`, {
        update: { ...AVAILABLE, state: "updating", progress: 1 },
      });
      mqtt.deliver(`${BASE}/Salon`, {
        update: { ...AVAILABLE, state: "updating", progress: 2 },
      });
      expect(changes).toBe(before + 2);
    });
  });

  it("forgets the bridge state when the broker connection drops", () => {
    makeBridge();
    mqtt.emit("connect");
    mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
    mqtt.emit("close");
    expect(bridge.status()[0]!.online).toBeUndefined();
    mqtt.emit("connect");
    expect(bridge.status()[0]!.online).toBeUndefined();
    mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
    expect(bridge.status()[0]!.online).toBe(true);
  });

  describe("PUT", () => {
    beforeEach(() => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
    });

    function put(path: string, value: unknown): Promise<ActionResult> {
      const handler = app.puts.get(path);
      if (handler === undefined) throw new Error(`no PUT handler for ${path}`);
      return new Promise((resolve) => {
        const immediate = handler("vessels.self", path, value, resolve);
        if (immediate.state !== "PENDING") resolve(immediate);
      });
    }

    it("registers handlers for writable values only", () => {
      expect(app.puts.has("zigbee.main.salon.comfortTemperatureMax")).toBe(
        true,
      );
      expect(app.puts.has("zigbee.main.salon.temperature")).toBe(false);
    });

    it("publishes a converted /set request", async () => {
      const result = await put(
        "zigbee.main.salon.comfortTemperatureMax",
        299.15,
      );
      expect(result).toEqual({ state: "COMPLETED", statusCode: 200 });
      expect(mqtt.published).toEqual([
        {
          topic: `${BASE}/Salon/set`,
          message: '{"comfort_temperature_max":26}',
        },
      ]);
    });

    it("rejects invalid values without publishing", async () => {
      const result = await put("zigbee.main.salon.temperatureUnits", "kelvin");
      expect(result.statusCode).toBe(400);
      expect(mqtt.published).toEqual([]);
    });

    it("reports a broker failure", async () => {
      mqtt.failPublish = true;
      const result = await put("zigbee.main.salon.temperatureUnits", "celsius");
      expect(result).toMatchObject({ statusCode: 502, message: "broker gone" });
    });

    it("answers 404 once the device is gone", async () => {
      mqtt.deliver(`${BASE}/bridge/devices`, []);
      const result = await put("zigbee.main.salon.temperatureUnits", "celsius");
      expect(result.statusCode).toBe(404);
    });

    it("starts a siren through its set-only property", async () => {
      mqtt.deliver(`${BASE}/bridge/devices`, [siren()]);
      const result = await put("zigbee.main.siren.sirenOn", 1);
      expect(result).toEqual({ state: "COMPLETED", statusCode: 200 });
      expect(mqtt.published).toEqual([
        { topic: `${BASE}/Siren/set`, message: '{"siren_on":"ON"}' },
      ]);
      // The siren reports it anyway, so the path shows it.
      mqtt.deliver(`${BASE}/Siren`, { siren_on: "ON" });
      expect(app.values()["zigbee.main.siren.sirenOn"]).toBe(true);
    });
  });

  // SONOFF SNZB-09P: siren_on carries only the set flag.
  function siren() {
    return {
      ieee_address: "0xa4c1382db7b60000",
      friendly_name: "Siren",
      type: "Router",
      supported: true,
      definition: {
        model: "SNZB-09P",
        vendor: "SONOFF",
        exposes: [
          {
            type: "binary",
            name: "siren_on",
            property: "siren_on",
            label: "Siren on",
            access: 2,
            value_on: "ON",
            value_off: "OFF",
          },
          {
            type: "numeric",
            name: "alarm_duration",
            property: "alarm_duration",
            access: 7,
            unit: "s",
          },
        ],
      },
    };
  }

  describe("set-only paths", () => {
    const SIREN_ON = "zigbee.main.siren.sirenOn";
    const DURATION = "zigbee.main.siren.alarmDuration";

    /** Paths the last delta emptied. */
    function emptied(): string[] {
      const values = (app.deltas.at(-1)!.updates[0]!.values ?? []) as {
        path: string;
        value: unknown;
      }[];
      return values.filter((v) => v.value === null).map((v) => v.path);
    }

    it("get meta and a PUT handler before any value", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [siren()]);
      const meta = app.deltas[0]!.updates[0]!.meta as { path: string }[];
      expect(meta.map((m) => m.path)).toContain(SIREN_ON);
      expect(app.puts.has(SIREN_ON)).toBe(true);
    });

    it("are emptied on offline only once they hold a value", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [siren()]);
      mqtt.deliver(`${BASE}/Siren`, { alarm_duration: 10 });
      mqtt.deliver(`${BASE}/Siren/availability`, { state: "offline" });
      expect(emptied()).toEqual([DURATION]);

      mqtt.deliver(`${BASE}/Siren/availability`, { state: "online" });
      mqtt.deliver(`${BASE}/Siren`, { siren_on: "ON" });
      mqtt.deliver(`${BASE}/Siren/availability`, { state: "offline" });
      expect(emptied()).toEqual([SIREN_ON, DURATION]);
      // Emptied once; the next offline leaves the command path alone.
      mqtt.deliver(`${BASE}/Siren/availability`, { state: "online" });
      mqtt.deliver(`${BASE}/Siren/availability`, { state: "offline" });
      expect(emptied()).toEqual([DURATION]);
    });

    it("are emptied on stop and removal only once they hold a value", async () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [siren()]);
      mqtt.deliver(`${BASE}/Siren`, { alarm_duration: 10 });
      mqtt.deliver(`${BASE}/bridge/devices`, []);
      expect(emptied()).toEqual([DURATION]);

      mqtt.deliver(`${BASE}/bridge/devices`, [siren()]);
      mqtt.deliver(`${BASE}/Siren`, { siren_on: "OFF" });
      const before = app.deltas.length;
      await bridge.stop();
      expect(app.deltas.length).toBe(before + 1);
      expect(emptied()).toEqual([SIREN_ON, DURATION]);
    });

    it("are emptied on stop only once they hold a value", async () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [siren()]);
      await bridge.stop();
      expect(emptied()).toEqual([DURATION]);
    });

    it("are emptied once when a rename moves them", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [siren()]);
      mqtt.deliver(`${BASE}/Siren`, { siren_on: "ON" });
      mqtt.deliver(`${BASE}/bridge/devices`, [
        { ...siren(), friendly_name: "Horn" },
      ]);
      expect(emptied()).toEqual([SIREN_ON, DURATION]);
      // The new path got no value yet, so offline leaves it alone.
      mqtt.deliver(`${BASE}/Horn/availability`, { state: "offline" });
      expect(emptied()).toEqual(["zigbee.main.horn.alarmDuration"]);
    });

    it("are emptied when another device takes the path", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [siren()]);
      mqtt.deliver(`${BASE}/Siren`, { siren_on: "ON" });
      mqtt.deliver(`${BASE}/bridge/devices`, [
        { ...siren(), friendly_name: "Old" },
        { ...siren(), friendly_name: "Siren", ieee_address: "0xb" },
      ]);
      expect(emptied()).toEqual([SIREN_ON, DURATION]);
      // Taken over without a value of its own: offline sends no null.
      mqtt.deliver(`${BASE}/Siren/availability`, { state: "offline" });
      expect(emptied()).toEqual([DURATION]);
    });
  });

  describe("value lists in the metadata", () => {
    function device(values: unknown[]) {
      return {
        ieee_address: "0xa4c1382db7b60000",
        friendly_name: "Siren",
        type: "Router",
        supported: true,
        definition: {
          model: "SNZB-09P",
          vendor: "SONOFF",
          exposes: [
            {
              type: "enum",
              name: "alarm_sound_type",
              property: "alarm_sound_type",
              access: 7,
              values,
            },
          ],
        },
      };
    }

    /** The metadata the last device list sent for the sound path. */
    function lastMeta(): Record<string, unknown> | undefined {
      for (const delta of [...app.deltas].reverse()) {
        for (const update of delta.updates) {
          const entry = (
            (update.meta ?? []) as {
              path: string;
              value: Record<string, unknown>;
            }[]
          ).find((m) => m.path === "zigbee.main.siren.alarmSoundType");
          if (entry !== undefined) return entry.value;
        }
      }
      return undefined;
    }

    it("clears a list once the path stops having one", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [device(["siren_classic"])]);
      expect(lastMeta()?.enum).toEqual(["siren_classic"]);
      // The device's values turned numeric: no list, and the old one goes.
      mqtt.deliver(`${BASE}/bridge/devices`, [device([1, 2])]);
      expect(lastMeta()).toHaveProperty("enum", null);
      // Cleared once; later lists leave the field out again.
      mqtt.deliver(`${BASE}/bridge/devices`, [device([1, 2])]);
      expect(lastMeta()).not.toHaveProperty("enum");
    });

    it("clears a list given before a plugin restart", () => {
      const saved: (readonly string[])[] = [];
      const store = {
        load: () => ["zigbee.main.siren.alarmSoundType"],
        save: (paths: readonly string[]) => saved.push(paths),
      };
      bridge = new ZigbeeBridge(app, {
        url: "mqtt://127.0.0.1:1883",
        networks: [{ id: "main", baseTopic: BASE }],
        pathTemplate: "zigbee.{network}.{name}",
        overrides: [],
        connect: () => mqtt,
        enumPaths: store,
      });
      bridge.start();
      mqtt.emit("connect");
      mqtt.deliver(`${BASE}/bridge/devices`, [device([1, 2])]);
      expect(lastMeta()).toHaveProperty("enum", null);
      expect(saved).toEqual([[]]);
      // Saved only when the set changes.
      mqtt.deliver(`${BASE}/bridge/devices`, [device(["siren_classic"])]);
      mqtt.deliver(`${BASE}/bridge/devices`, [device(["siren_classic"])]);
      expect(saved).toEqual([[], ["zigbee.main.siren.alarmSoundType"]]);
    });

    it("tries a failed save again with the next list", () => {
      const saved: (readonly string[])[] = [];
      let failing = true;
      bridge = new ZigbeeBridge(app, {
        url: "mqtt://127.0.0.1:1883",
        networks: [{ id: "main", baseTopic: BASE }],
        pathTemplate: "zigbee.{network}.{name}",
        overrides: [],
        connect: () => mqtt,
        enumPaths: {
          load: () => [],
          save: (paths) => {
            if (failing) throw new Error("read-only file system");
            saved.push(paths);
          },
        },
      });
      bridge.start();
      mqtt.emit("connect");
      mqtt.deliver(`${BASE}/bridge/devices`, [device(["siren_classic"])]);
      expect(saved).toEqual([]);
      failing = false;
      mqtt.deliver(`${BASE}/bridge/devices`, [device(["siren_classic"])]);
      expect(saved).toEqual([["zigbee.main.siren.alarmSoundType"]]);
    });
  });

  it("opens pairing through the bridge request API", async () => {
    makeBridge();
    const opened = bridge.permitJoin("main", 254);
    await Promise.resolve();
    const request = mqtt.published.at(-1)!;
    expect(request.topic).toBe(`${BASE}/bridge/request/permit_join`);
    const { time, transaction } = JSON.parse(request.message) as {
      time: number;
      transaction: string;
    };
    expect(time).toBe(254);
    mqtt.deliver(`${BASE}/bridge/response/permit_join`, {
      status: "ok",
      data: { time: 254 },
      transaction,
    });
    await expect(opened).resolves.toBeUndefined();
    await expect(bridge.permitJoin("nope", 10)).rejects.toThrow(
      /unknown network/,
    );
  });

  it("reports the pairing window from bridge/info", () => {
    makeBridge();
    const end = Date.now() + 120_000;
    mqtt.deliver(`${BASE}/bridge/info`, {
      permit_join: true,
      permit_join_end: end,
    });
    const seconds = bridge.status()[0]!.pairingSeconds;
    expect(seconds).toBeGreaterThan(115);
    expect(seconds).toBeLessThanOrEqual(120);
    mqtt.deliver(`${BASE}/bridge/info`, { permit_join: false });
    expect(bridge.status()[0]!.pairingSeconds).toBeUndefined();
  });

  describe("retained state", () => {
    const SEEN = "2026-10-28T01:07:19.523Z";

    function lastUpdate() {
      return app.deltas.at(-1)!.updates[0] as {
        timestamp?: string;
        values?: { path: string; value: unknown }[];
      };
    }

    it("replays state that arrived before the device list, at its last_seen time", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/Salon`, { temperature: 21.3, last_seen: SEEN });
      expect(app.values()).toEqual({});
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      expect(app.values()["zigbee.main.salon.temperature"]).toBe(294.45);
      expect(lastUpdate().timestamp).toBe(SEEN);

      // Consumed once: a later device list does not replay it again.
      const count = app.deltas.length;
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      expect(app.deltas.length).toBe(count + 1); // meta only
    });

    it("reads epoch last_seen and falls back to the receipt time", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon`, {
        temperature: 20,
        last_seen: Date.parse(SEEN),
      });
      expect(lastUpdate().timestamp).toBe(SEEN);

      const before = Date.now();
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20, last_seen: "never" });
      expect(Date.parse(lastUpdate().timestamp!)).toBeGreaterThanOrEqual(
        before,
      );
    });

    it("does not read a button's last action from its retained state", () => {
      const retained = (body: unknown) =>
        mqtt.emit(
          "message",
          `${BASE}/Blinds`,
          Buffer.from(JSON.stringify(body)),
          { retain: true },
        );
      makeBridge();
      // Before the device list, and after it.
      retained({ action: "1_double", action_group: 3, battery: 100 });
      mqtt.deliver(`${BASE}/bridge/devices`, [button("Blinds")]);
      retained({ action: "1_double", action_group: 3, battery: 90 });
      expect(app.values()["zigbee.main.blinds.battery"]).toBe(0.9);
      expect(app.values()).not.toHaveProperty("zigbee.main.blinds.action");
      expect(app.values()).not.toHaveProperty("zigbee.main.blinds.actionGroup");

      mqtt.deliver(`${BASE}/Blinds`, { action: "1_single", battery: 90 });
      expect(app.values()["zigbee.main.blinds.action"]).toBe("1_single");
    });

    it("does not read a button's last action from a state held while it was offline", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [button("Blinds")]);
      mqtt.deliver(`${BASE}/Blinds/availability`, { state: "offline" });
      mqtt.emit(
        "message",
        `${BASE}/Blinds`,
        Buffer.from(JSON.stringify({ action: "1_double", battery: 90 })),
        { retain: true },
      );
      mqtt.deliver(`${BASE}/Blinds/availability`, { state: "online" });
      expect(app.values()["zigbee.main.blinds.battery"]).toBe(0.9);
      // Emptied when the device went offline, and not filled again.
      expect(app.values()["zigbee.main.blinds.action"]).toBeNull();
    });

    it("forgets early state that an empty retained message cleared", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/Salon`, { temperature: 21.3 });
      mqtt.emit("message", `${BASE}/Salon`, Buffer.alloc(0));
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      expect(app.values()).toEqual({});
    });

    it("asks Zigbee2MQTT once to retain state and add last_seen", () => {
      makeBridge();
      const info = {
        config: { device_options: {}, advanced: { last_seen: "disable" } },
      };
      mqtt.deliver(`${BASE}/bridge/info`, info);
      mqtt.deliver(`${BASE}/bridge/info`, info);
      const requests = mqtt.published.filter(
        (m) => m.topic === `${BASE}/bridge/request/options`,
      );
      expect(requests).toHaveLength(1);
      expect(JSON.parse(requests[0]!.message)).toMatchObject({
        options: {
          device_options: { retain: true },
          advanced: { last_seen: "ISO_8601" },
        },
      });
    });

    it("waits for Zigbee2MQTT to come online before asking", () => {
      makeBridge();
      const info = {
        config: { device_options: {}, advanced: { last_seen: "disable" } },
      };
      mqtt.deliver(`${BASE}/bridge/state`, { state: "offline" });
      mqtt.deliver(`${BASE}/bridge/info`, info);
      expect(mqtt.published).toHaveLength(0);
      expect(app.errors).toHaveLength(0);
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      mqtt.deliver(`${BASE}/bridge/info`, info);
      expect(mqtt.published.map((m) => m.topic)).toEqual([
        `${BASE}/bridge/request/options`,
      ]);
    });

    it("asks again after Zigbee2MQTT refused the options", async () => {
      makeBridge();
      const info = {
        config: { device_options: {}, advanced: { last_seen: "disable" } },
      };
      mqtt.deliver(`${BASE}/bridge/info`, info);
      const { transaction } = JSON.parse(mqtt.published[0]!.message) as {
        transaction: string;
      };
      mqtt.deliver(`${BASE}/bridge/response/options`, {
        status: "error",
        error: "nope",
        transaction,
      });
      await Promise.resolve();
      expect(app.errors.at(-1)).toMatch(
        /could not set Zigbee2MQTT's options: nope/,
      );
      mqtt.deliver(`${BASE}/bridge/info`, info);
      expect(mqtt.published).toHaveLength(2);
    });

    it("leaves Zigbee2MQTT's options alone once they are set", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/info`, {
        config: {
          device_options: { retain: true },
          advanced: { last_seen: "epoch" },
          availability: { enabled: true },
        },
      });
      expect(mqtt.published).toEqual([]);
    });

    it("turns availability on and restarts Zigbee2MQTT when it must", async () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/info`, {
        config: {
          device_options: { retain: true },
          advanced: { last_seen: "ISO_8601" },
          availability: { enabled: false },
        },
      });
      const request = mqtt.published.at(-1)!;
      expect(request.topic).toBe(`${BASE}/bridge/request/options`);
      const { options, transaction } = JSON.parse(request.message) as {
        options: unknown;
        transaction: string;
      };
      expect(options).toEqual({ availability: { enabled: true } });
      mqtt.deliver(`${BASE}/bridge/response/options`, {
        status: "ok",
        data: { restart_required: true },
        transaction,
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(mqtt.published.at(-1)!.topic).toBe(
        `${BASE}/bridge/request/restart`,
      );
    });

    it("asks for the restart again after a failed request", async () => {
      makeBridge();
      const info = { config: { availability: { enabled: false } } };
      const answer = (body: Record<string, unknown>) => {
        const request = mqtt.published.at(-1)!;
        const name = request.topic.slice(`${BASE}/bridge/request/`.length);
        const { transaction } = JSON.parse(request.message) as {
          transaction: string;
        };
        mqtt.deliver(`${BASE}/bridge/response/${name}`, {
          ...body,
          transaction,
        });
      };
      const restarts = () =>
        mqtt.published.filter((m) => m.topic.endsWith("/request/restart"))
          .length;
      mqtt.deliver(`${BASE}/bridge/info`, info);
      answer({ status: "ok", data: { restart_required: true } });
      await Promise.resolve();
      expect(restarts()).toBe(1);
      answer({ status: "error", error: "busy" });
      await Promise.resolve();
      mqtt.deliver(`${BASE}/bridge/info`, info);
      expect(restarts()).toBe(2);
      answer({ status: "ok", data: {} });
      await Promise.resolve();
      mqtt.deliver(`${BASE}/bridge/info`, info);
      expect(restarts()).toBe(2);
    });

    it("counts any return from offline as the restart", async () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      mqtt.deliver(`${BASE}/bridge/info`, {
        config: { availability: { enabled: false } },
      });
      const { transaction } = JSON.parse(mqtt.published.at(-1)!.message) as {
        transaction: string;
      };
      mqtt.deliver(`${BASE}/bridge/response/options`, {
        status: "ok",
        data: { restart_required: true },
        transaction,
      });
      await Promise.resolve();
      // Zigbee2MQTT restarts before it answers; going offline fails the request.
      mqtt.deliver(`${BASE}/bridge/state`, { state: "offline" });
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      mqtt.deliver(`${BASE}/bridge/info`, {
        config: { availability: { enabled: true } },
      });
      expect(
        mqtt.published.filter((m) => m.topic.endsWith("/request/restart")),
      ).toHaveLength(1);
    });

    it("leaves the restart to the owner of an external Zigbee2MQTT", async () => {
      bridge = new ZigbeeBridge(app, {
        url: "mqtt://127.0.0.1:1883",
        networks: [{ id: "main", baseTopic: BASE }],
        pathTemplate: "zigbee.{network}.{name}",
        overrides: [],
        connect: () => mqtt,
        managed: false,
      });
      bridge.start();
      mqtt.emit("connect");
      mqtt.deliver(`${BASE}/bridge/info`, {
        config: { availability: { enabled: false } },
      });
      const { transaction } = JSON.parse(mqtt.published.at(-1)!.message) as {
        transaction: string;
      };
      mqtt.deliver(`${BASE}/bridge/response/options`, {
        status: "ok",
        data: { restart_required: true },
        transaction,
      });
      await Promise.resolve();
      expect(mqtt.published.map((m) => m.topic)).toEqual([
        `${BASE}/bridge/request/options`,
      ]);
    });

    it("does not restart for a pending change it did not make", async () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/info`, {
        config: {
          device_options: {},
          advanced: { last_seen: "ISO_8601" },
          availability: { enabled: true },
        },
      });
      const { transaction } = JSON.parse(mqtt.published.at(-1)!.message) as {
        transaction: string;
      };
      // restart_required stays set for a whole Zigbee2MQTT run.
      mqtt.deliver(`${BASE}/bridge/response/options`, {
        status: "ok",
        data: { restart_required: true },
        transaction,
      });
      await Promise.resolve();
      expect(mqtt.published.map((m) => m.topic)).toEqual([
        `${BASE}/bridge/request/options`,
      ]);
    });

    it("restarts after an unanswered options request that asked for availability", async () => {
      makeBridge([], 20);
      mqtt.deliver(`${BASE}/bridge/info`, {
        config: { availability: { enabled: false } },
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      // Zigbee2MQTT saved it but the answer got lost.
      mqtt.deliver(`${BASE}/bridge/info`, {
        config: {
          device_options: { retain: true },
          advanced: { last_seen: "ISO_8601" },
          availability: { enabled: true },
        },
      });
      expect(mqtt.published.map((m) => m.topic)).toEqual([
        `${BASE}/bridge/request/options`,
        `${BASE}/bridge/request/restart`,
      ]);
    });

    it("does not retry the restart while Zigbee2MQTT is offline, nor once it is done", async () => {
      makeBridge();
      const info = { config: { availability: { enabled: false } } };
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      mqtt.deliver(`${BASE}/bridge/info`, info);
      const answer = (body: Record<string, unknown>) => {
        const request = mqtt.published.at(-1)!;
        const name = request.topic.slice(`${BASE}/bridge/request/`.length);
        const { transaction } = JSON.parse(request.message) as {
          transaction: string;
        };
        mqtt.deliver(`${BASE}/bridge/response/${name}`, {
          ...body,
          transaction,
        });
      };
      const restarts = () =>
        mqtt.published.filter((m) => m.topic.endsWith("/request/restart"))
          .length;
      answer({ status: "ok", data: { restart_required: true } });
      await Promise.resolve();
      answer({ status: "error", error: "busy" });
      await Promise.resolve();
      expect(restarts()).toBe(1);
      // Offline (without a return yet): no retry.
      mqtt.deliver(`${BASE}/bridge/state`, { state: "offline" });
      mqtt.deliver(`${BASE}/bridge/info`, { ...info, restart_required: true });
      expect(restarts()).toBe(1);
      // A bridge/info that no longer needs a restart settles it.
      mqtt.emit("close");
      mqtt.emit("connect");
      mqtt.deliver(`${BASE}/bridge/info`, { ...info, restart_required: false });
      mqtt.deliver(`${BASE}/bridge/info`, { ...info, restart_required: false });
      expect(restarts()).toBe(1);
    });

    it("checks the options once, not again when the user changes them later", () => {
      makeBridge();
      const all = {
        device_options: { retain: true },
        advanced: { last_seen: "ISO_8601" },
      };
      mqtt.deliver(`${BASE}/bridge/info`, {
        config: { ...all, availability: { enabled: true } },
      });
      mqtt.deliver(`${BASE}/bridge/info`, {
        config: { ...all, availability: { enabled: false } },
        restart_required: true,
      });
      expect(mqtt.published).toEqual([]);
    });

    it("asks again for a failed restart after a while, a few times", async () => {
      vi.useFakeTimers();
      try {
        makeBridge();
        mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
        mqtt.deliver(`${BASE}/bridge/info`, {
          config: { availability: { enabled: false } },
        });
        const answerLast = (body: Record<string, unknown>) => {
          const request = mqtt.published.at(-1)!;
          const name = request.topic.slice(`${BASE}/bridge/request/`.length);
          const { transaction } = JSON.parse(request.message) as {
            transaction: string;
          };
          mqtt.deliver(`${BASE}/bridge/response/${name}`, {
            ...body,
            transaction,
          });
        };
        const restarts = () =>
          mqtt.published.filter((m) => m.topic.endsWith("/request/restart"))
            .length;
        answerLast({ status: "ok", data: { restart_required: true } });
        await vi.advanceTimersByTimeAsync(0);
        for (let i = 1; i <= 6; i++) {
          expect(restarts()).toBe(i);
          answerLast({ status: "error", error: "busy" });
          await vi.advanceTimersByTimeAsync(30_000);
        }
        // Five timed retries, then it waits for the next bridge/info.
        expect(restarts()).toBe(6);
      } finally {
        vi.useRealTimers();
      }
    });

    it("retries the restart on a timer only while it may, and not after stop", async () => {
      vi.useFakeTimers();
      try {
        makeBridge([], 20);
        mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
        mqtt.deliver(`${BASE}/bridge/info`, {
          config: { availability: { enabled: false } },
        });
        // No answer: Zigbee2MQTT may have saved availability anyway.
        await vi.advanceTimersByTimeAsync(20);
        const restarts = () =>
          mqtt.published.filter((m) => m.topic.endsWith("/request/restart"))
            .length;
        // Offline when the timer fires: its return will be the restart.
        mqtt.deliver(`${BASE}/bridge/state`, { state: "offline" });
        await vi.advanceTimersByTimeAsync(30_000);
        expect(restarts()).toBe(0);
        // A restart request in flight when the bridge stops schedules nothing.
        mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
        mqtt.deliver(`${BASE}/bridge/info`, {
          config: { availability: { enabled: true } },
          restart_required: true,
        });
        expect(restarts()).toBe(0);
        await bridge.stop();
        await vi.advanceTimersByTimeAsync(5 * 30_000);
        expect(restarts()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("schedules no timed restart for an external Zigbee2MQTT", async () => {
      vi.useFakeTimers();
      try {
        bridge = new ZigbeeBridge(app, {
          url: "mqtt://127.0.0.1:1883",
          networks: [{ id: "main", baseTopic: BASE }],
          pathTemplate: "zigbee.{network}.{name}",
          overrides: [],
          connect: () => mqtt,
          managed: false,
          requestTimeoutMs: 20,
        });
        bridge.start();
        mqtt.emit("connect");
        mqtt.deliver(`${BASE}/bridge/info`, {
          config: { availability: { enabled: false } },
        });
        await vi.advanceTimersByTimeAsync(5 * 30_000);
        expect(
          mqtt.published.filter((m) => m.topic.endsWith("/request/restart")),
        ).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps a needed restart across an MQTT reconnect of Zigbee2MQTT", async () => {
      makeBridge();
      const info = { config: { availability: { enabled: false } } };
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      mqtt.deliver(`${BASE}/bridge/info`, { ...info, restart_required: false });
      const answerLast = (body: Record<string, unknown>) => {
        const request = mqtt.published.at(-1)!;
        const name = request.topic.slice(`${BASE}/bridge/request/`.length);
        const { transaction } = JSON.parse(request.message) as {
          transaction: string;
        };
        mqtt.deliver(`${BASE}/bridge/response/${name}`, {
          ...body,
          transaction,
        });
      };
      const restarts = () =>
        mqtt.published.filter((m) => m.topic.endsWith("/request/restart"))
          .length;
      answerLast({ status: "ok", data: { restart_required: true } });
      await Promise.resolve();
      answerLast({ status: "error", error: "busy" });
      await Promise.resolve();
      expect(restarts()).toBe(1);
      // Zigbee2MQTT's MQTT connection drops and comes back: same process.
      mqtt.deliver(`${BASE}/bridge/state`, { state: "offline" });
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      mqtt.deliver(`${BASE}/bridge/info`, { ...info, restart_required: true });
      expect(restarts()).toBe(2);
    });

    it("does not restart Zigbee2MQTT when the options need no restart", async () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/info`, {
        config: { availability: { enabled: true } },
      });
      const { transaction } = JSON.parse(mqtt.published.at(-1)!.message) as {
        transaction: string;
      };
      mqtt.deliver(`${BASE}/bridge/response/options`, {
        status: "ok",
        data: { restart_required: false },
        transaction,
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(mqtt.published.map((m) => m.topic)).toEqual([
        `${BASE}/bridge/request/options`,
      ]);
    });
  });

  describe("availability", () => {
    const PATH = "zigbee.main.salon.temperature";

    function lastValue(path: string): unknown {
      let found: unknown = "never";
      for (const delta of app.deltas) {
        for (const update of delta.updates) {
          for (const v of (update.values ?? []) as {
            path: string;
            value: unknown;
          }[]) {
            if (v.path === path) found = v.value;
          }
        }
      }
      return found;
    }

    it("empties a device's paths when Zigbee2MQTT reports it offline", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20 });
      expect(lastValue(PATH)).toBeCloseTo(293.15, 6);
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "offline" });
      expect(lastValue(PATH)).toBeNull();
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "online" });
      mqtt.deliver(`${BASE}/Salon`, { temperature: 21 });
      expect(lastValue(PATH)).toBeCloseTo(294.15, 6);
    });

    it("ends empty after a first subscribe, in Mosquitto's replay order", () => {
      makeBridge();
      // Mosquitto replays a topic before its subtopics.
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20 });
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "offline" });
      expect(lastValue(PATH)).toBeNull();
    });

    it("keeps the cached state Zigbee2MQTT sends on start for an offline device", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20 });
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "offline" });
      // A restart: availability first, then every cached state, live.
      mqtt.deliver(`${BASE}/bridge/state`, { state: "offline" });
      mqtt.deliver(`${BASE}/bridge/state`, { state: "online" });
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "offline" });
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20 });
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      expect(lastValue(PATH)).toBeNull();
    });

    it("fills the paths with the held state once the device is back", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "offline" });
      mqtt.deliver(`${BASE}/Salon`, { temperature: 21 });
      // A device list rebuild before its "online" does not lose the report.
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      expect(lastValue(PATH)).toBeNull();
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "online" });
      expect(lastValue(PATH)).toBeCloseTo(294.15, 6);
    });

    it("fills the paths of a device that came back while MQTT was down", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "offline" });
      mqtt.emit("close");
      mqtt.emit("connect");
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon`, { temperature: 22 });
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "online" });
      expect(lastValue(PATH)).toBeCloseTo(295.15, 6);
    });

    it("holds the state of an offline device that is not listed yet", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "offline" });
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20 });
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      expect(lastValue(PATH)).toBeNull();
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "online" });
      expect(lastValue(PATH)).toBeCloseTo(293.15, 6);
    });

    it("takes a newer report as the device being back without an online", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon`, {
        temperature: 20,
        last_seen: "2026-12-07T10:00:00.000Z",
      });
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "offline" });
      // Zigbee2MQTT's start republishes the cached state: same last_seen.
      mqtt.deliver(`${BASE}/Salon`, {
        temperature: 20,
        last_seen: "2026-12-07T10:00:00.000Z",
      });
      expect(lastValue(PATH)).toBeNull();
      // Availability switched off for the device: no "online" will come,
      // but a newer report shows it is back.
      mqtt.deliver(`${BASE}/Salon`, {
        temperature: 22,
        last_seen: "2026-12-07T11:00:00.000Z",
      });
      expect(lastValue(PATH)).toBeCloseTo(295.15, 6);
    });

    it("does not judge a report against one from before an MQTT gap", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon`, {
        temperature: 20,
        last_seen: "2026-12-07T10:00:00.000Z",
      });
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "offline" });
      mqtt.emit("close");
      mqtt.emit("connect");
      // Reported during the gap, then went offline again: the replay order
      // of another broker could bring the offline first.
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "offline" });
      mqtt.deliver(`${BASE}/Salon`, {
        temperature: 22,
        last_seen: "2026-12-07T10:30:00.000Z",
      });
      expect(lastValue(PATH)).toBeNull();
      // The retained device list is replayed too.
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      // A report after the replay is judged against the replayed one.
      mqtt.deliver(`${BASE}/Salon`, {
        temperature: 23,
        last_seen: "2026-12-07T11:00:00.000Z",
      });
      expect(lastValue(PATH)).toBeCloseTo(296.15, 6);
    });

    it("does not give a held state to another device that took the name", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [
        sensor("Salon", "0x0000000000000001"),
      ]);
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "offline" });
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20 });
      mqtt.emit("close");
      mqtt.emit("connect");
      // Another sensor got the name while MQTT was down.
      mqtt.deliver(`${BASE}/bridge/devices`, [
        sensor("Salon", "0x0000000000000002"),
      ]);
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "online" });
      expect(lastValue(PATH)).toBeNull();
    });

    it("waits for the device list after an MQTT gap before releasing", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [
        sensor("Salon", "0x0000000000000001"),
      ]);
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "offline" });
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20 });
      mqtt.emit("close");
      mqtt.emit("connect");
      // Another device has the name now; its "online" comes before the list.
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "online" });
      mqtt.deliver(`${BASE}/bridge/devices`, [
        sensor("Salon", "0x0000000000000002"),
      ]);
      expect(lastValue(PATH)).toBeNull();
    });

    it("keeps what the new owner of a name sent before the list", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [
        sensor("Salon", "0x0000000000000001"),
      ]);
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "offline" });
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20 });
      mqtt.emit("close");
      mqtt.emit("connect");
      mqtt.deliver(`${BASE}/Salon`, { temperature: 25 });
      mqtt.deliver(`${BASE}/bridge/devices`, [
        sensor("Salon", "0x0000000000000002"),
      ]);
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "online" });
      expect(lastValue(PATH)).toBeCloseTo(298.15, 6);
    });

    it("does not let a held state overwrite a newer report after a gap", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "offline" });
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20 });
      mqtt.emit("close");
      mqtt.emit("connect");
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "online" });
      mqtt.deliver(`${BASE}/Salon`, { temperature: 25 });
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      expect(lastValue(PATH)).toBeCloseTo(298.15, 6);
    });

    it("empties a path that another device serves after a gap", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [
        sensor("Salon", "0x0000000000000001"),
      ]);
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20 });
      mqtt.emit("close");
      mqtt.emit("connect");
      mqtt.deliver(`${BASE}/bridge/devices`, [
        sensor("Salon", "0x0000000000000002"),
      ]);
      expect(lastValue(PATH)).toBeNull();
    });

    it("drops states kept before a second MQTT gap", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [
        sensor("Salon", "0x0000000000000001"),
      ]);
      mqtt.emit("close");
      mqtt.emit("connect");
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20 });
      mqtt.emit("close");
      mqtt.emit("connect");
      mqtt.deliver(`${BASE}/bridge/devices`, [
        sensor("Salon", "0x0000000000000002"),
      ]);
      expect(lastValue(PATH)).toBeNull();
    });

    it("does not let unlisted names push out held states of listed devices", () => {
      makeBridge();
      const many = Array.from({ length: 300 }, (_, i) =>
        sensor(`S${String(i)}`, `0x${i.toString(16).padStart(16, "0")}`),
      );
      mqtt.deliver(`${BASE}/bridge/devices`, many);
      for (let i = 0; i < 300; i++) {
        mqtt.deliver(`${BASE}/S${String(i)}/availability`, {
          state: "offline",
        });
        mqtt.deliver(`${BASE}/S${String(i)}`, { temperature: 20 });
      }
      mqtt.deliver(`${BASE}/Group1/availability`, { state: "offline" });
      mqtt.deliver(`${BASE}/Group1`, { state: "ON" });
      mqtt.deliver(`${BASE}/S0/availability`, { state: "online" });
      expect(lastValue("zigbee.main.s0.temperature")).toBeCloseTo(293.15, 6);
    });

    it("counts only unlisted names against the cap", () => {
      makeBridge();
      const listed = Array.from({ length: 256 }, (_, i) =>
        sensor(`S${String(i)}`, `0x${i.toString(16).padStart(16, "0")}`),
      );
      mqtt.deliver(`${BASE}/bridge/devices`, listed);
      for (let i = 0; i < 256; i++) {
        mqtt.deliver(`${BASE}/S${String(i)}/availability`, {
          state: "offline",
        });
        mqtt.deliver(`${BASE}/S${String(i)}`, { temperature: 20 });
      }
      // Two devices not listed yet go offline and report.
      for (const name of ["New1", "New2"]) {
        mqtt.deliver(`${BASE}/${name}/availability`, { state: "offline" });
        mqtt.deliver(`${BASE}/${name}`, { temperature: 21 });
      }
      mqtt.deliver(`${BASE}/bridge/devices`, [
        ...listed,
        sensor("New1", "0x00000000000a0001"),
        sensor("New2", "0x00000000000a0002"),
      ]);
      mqtt.deliver(`${BASE}/New1/availability`, { state: "online" });
      expect(lastValue("zigbee.main.new1.temperature")).toBeCloseTo(294.15, 6);
    });

    it("holds the states of many listed offline devices", () => {
      makeBridge();
      const many = Array.from({ length: 300 }, (_, i) =>
        sensor(`S${String(i)}`, `0x${i.toString(16).padStart(16, "0")}`),
      );
      mqtt.deliver(`${BASE}/bridge/devices`, many);
      for (let i = 0; i < 300; i++) {
        mqtt.deliver(`${BASE}/S${String(i)}/availability`, {
          state: "offline",
        });
        mqtt.deliver(`${BASE}/S${String(i)}`, { temperature: 20 });
      }
      mqtt.deliver(`${BASE}/S0/availability`, { state: "online" });
      expect(lastValue("zigbee.main.s0.temperature")).toBeCloseTo(293.15, 6);
    });

    it("drops what it held for a device whose availability topic was cleared", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon/availability`, { state: "offline" });
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20 });
      mqtt.emit("message", `${BASE}/Salon/availability`, Buffer.alloc(0));
      expect(lastValue(PATH)).toBeNull();
    });

    it("forgets an offline device whose availability topic was cleared", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.emit(
        "message",
        `${BASE}/Salon/availability`,
        Buffer.from("offline"),
      );
      mqtt.emit("message", `${BASE}/Salon/availability`, Buffer.alloc(0));
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20 });
      expect(lastValue(PATH)).toBeCloseTo(293.15, 6);
    });

    it("empties every path it serves when it stops", async () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20 });
      await bridge.stop();
      expect(lastValue(PATH)).toBeNull();
    });

    it("empties the paths no device serves after a rename", () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      mqtt.deliver(`${BASE}/Salon`, { temperature: 20 });
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Cockpit")]);
      expect(lastValue(PATH)).toBeNull();
      expect(lastValue("zigbee.main.cockpit.temperature")).toBe("never");
    });
  });

  describe("renameDevice", () => {
    const IEEE = "0x00124b0029fd1234";

    /** Answers the last bridge request the way Zigbee2MQTT would. */
    function respond(body: Record<string, unknown>) {
      const request = mqtt.published.at(-1)!;
      const name = request.topic.slice(`${BASE}/bridge/request/`.length);
      const { transaction } = JSON.parse(request.message) as {
        transaction: string;
      };
      mqtt.deliver(`${BASE}/bridge/response/${name}`, {
        ...body,
        transaction,
      });
    }

    function failure(promise: Promise<unknown>) {
      return promise.then(
        () => {
          throw new Error("expected a rejection");
        },
        (err: unknown) => err as BridgeRequestError,
      );
    }

    it("renames through the bridge request API and returns the new path", async () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor(IEEE, IEEE)]);
      const renamed = bridge.renameDevice("main", IEEE, "  Salon Klima ");
      await Promise.resolve();
      const request = mqtt.published.at(-1)!;
      expect(request.topic).toBe(`${BASE}/bridge/request/device/rename`);
      expect(JSON.parse(request.message)).toMatchObject({
        from: IEEE,
        to: "Salon Klima",
      });
      respond({ status: "ok", data: { from: IEEE, to: "Salon Klima" } });
      await expect(renamed).resolves.toEqual({
        friendlyName: "Salon Klima",
        basePath: "zigbee.main.salonKlima",
      });
    });

    it("passes Zigbee2MQTT's refusal on", async () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      const renamed = failure(bridge.renameDevice("main", IEEE, "a/1"));
      await Promise.resolve();
      respond({
        status: "error",
        error: "friendly_name is not allowed to end with /DIGIT",
      });
      const err = await renamed;
      expect(err.message).toMatch(/not allowed/);
      expect(err.statusCode).toBe(400);
    });

    it("ignores responses to other transactions and times out", async () => {
      makeBridge([], 20);
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      const renamed = failure(bridge.renameDevice("main", IEEE, "Cockpit"));
      mqtt.deliver(`${BASE}/bridge/response/device/rename`, {
        status: "ok",
        transaction: "someone-else",
      });
      const err = await renamed;
      expect(err.statusCode).toBe(504);
    });

    it("refuses a name whose path another device already uses", async () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [
        sensor("Salon"),
        sensor("Cockpit", "0x00124b0029fd9999"),
      ]);
      const err = await failure(bridge.renameDevice("main", IEEE, "cockpit"));
      expect(err.statusCode).toBe(409);
      expect(err.message).toContain("zigbee.main.cockpit");
      expect(mqtt.published).toEqual([]);
    });

    it("rejects unknown devices and empty names without asking Zigbee2MQTT", async () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      expect(
        (await failure(bridge.renameDevice("nope", IEEE, "x"))).statusCode,
      ).toBe(404);
      expect(
        (await failure(bridge.renameDevice("main", "0x1", "x"))).statusCode,
      ).toBe(404);
      expect(
        (await failure(bridge.renameDevice("main", IEEE, "  "))).statusCode,
      ).toBe(400);
      expect(mqtt.published).toEqual([]);
    });

    it("keeps a configured base path and skips a rename to the same name", async () => {
      makeBridge([
        {
          ieeeAddress: IEEE,
          basePath: "environment.inside.salon",
          enabled: true,
        },
      ]);
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      await expect(
        bridge.renameDevice("main", IEEE.toUpperCase(), "Salon"),
      ).resolves.toEqual({
        friendlyName: "Salon",
        basePath: "environment.inside.salon",
      });
      expect(mqtt.published).toEqual([]);
    });

    it("fails pending requests on stop", async () => {
      makeBridge();
      mqtt.deliver(`${BASE}/bridge/devices`, [sensor("Salon")]);
      const renamed = failure(bridge.renameDevice("main", IEEE, "Cockpit"));
      await Promise.resolve();
      await bridge.stop();
      expect((await renamed).message).toBe("stopped");
    });
  });
});

describe("pairing window", () => {
  it("reads it from bridge/info only while pairing is on", () => {
    expect(pairingEnd({ permit_join: true, permit_join_end: 5000 })).toBe(5000);
    expect(pairingEnd({ permit_join: false, permit_join_end: 5000 })).toBe(
      undefined,
    );
    expect(pairingEnd({ permit_join: true })).toBeUndefined();
    expect(pairingEnd(undefined)).toBeUndefined();
  });

  it("counts whole seconds up to the end", () => {
    expect(secondsUntil(10_000, 0)).toBe(10);
    expect(secondsUntil(10_001, 0)).toBe(11);
    expect(secondsUntil(10_000, 10_000)).toBeUndefined();
    expect(secondsUntil(undefined, 0)).toBeUndefined();
  });
});

describe("unstableNote", () => {
  it("is empty while Zigbee2MQTT runs steadily", () => {
    expect(
      unstableNote({
        coordinator: "espos",
        recentRestarts: 1,
        recentAdapterDisconnects: 1,
      }),
    ).toBe("");
  });

  it("points at a second Zigbee2MQTT for an espOS coordinator", () => {
    expect(
      unstableNote({
        coordinator: "espos",
        recentRestarts: 3,
        recentAdapterDisconnects: 3,
      }),
    ).toBe(
      ", lost the espOS coordinator 3× in 10 min; is another Zigbee2MQTT using it?",
    );
    expect(
      unstableNote({
        coordinator: "usb",
        recentRestarts: 2,
        recentAdapterDisconnects: 2,
      }),
    ).toBe(", lost the coordinator 2× in 10 min");
  });

  it("reports restarts without lost coordinators", () => {
    expect(
      unstableNote({
        coordinator: "usb",
        recentRestarts: 2,
        recentAdapterDisconnects: 0,
      }),
    ).toBe(", restarted 2× in 10 min");
  });
});

describe("logText", () => {
  it("drops Zigbee2MQTT's namespace prefix", () => {
    expect(logText("z2m: Adapter disconnected, stopping")).toBe(
      "Adapter disconnected, stopping",
    );
    expect(logText("zh:zboss:driv: ==> Error: x")).toBe("==> Error: x");
    expect(logText("no prefix here")).toBe("no prefix here");
  });
});

describe("availabilityState", () => {
  it("reads the JSON and the legacy payload", () => {
    expect(availabilityState(Buffer.from('{"state":"online"}'))).toBe(true);
    expect(availabilityState(Buffer.from('{"state":"offline"}'))).toBe(false);
    expect(availabilityState(Buffer.from("offline"))).toBe(false);
    expect(availabilityState(Buffer.from('{"state":"?"}'))).toBeUndefined();
  });
});

describe("availabilityEnabled", () => {
  it("reads the 2.x object and the 1.x forms", () => {
    expect(availabilityEnabled({ enabled: true })).toBe(true);
    expect(availabilityEnabled({ enabled: false })).toBe(false);
    expect(availabilityEnabled(true)).toBe(true);
    expect(availabilityEnabled({ active: { timeout: 10 } })).toBe(true);
    expect(availabilityEnabled(false)).toBe(false);
    expect(availabilityEnabled(undefined)).toBe(false);
  });
});
