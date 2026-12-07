import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionResult } from "@signalk/server-api";
import {
  BridgeRequestError,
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
    expect(app.values()).toEqual({ "zigbee.main.cockpit.temperature": 293.15 });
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
        /could not enable retained device state: nope/,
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
        },
      });
      expect(mqtt.published).toEqual([]);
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
