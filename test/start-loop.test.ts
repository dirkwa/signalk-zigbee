import type { ServerAPI } from "@signalk/server-api";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeRequestError, unstableNote } from "../src/bridge.js";
import { applyDefaults, type NetworkConfig } from "../src/config.js";
import { ZigbeeRunner } from "../src/runner.js";
import { coordinatorLinkError, startErrorFromLogs } from "../src/stack.js";

/** A failed start as Zigbee2MQTT 2.14.2 logged it on a boat, colours and all. */
const FAILED_START = [
  "[2026-12-07 09:43:08] \x1b[32minfo\x1b[39m: \tzh:zboss:driv: Form network",
  "[2026-12-07 09:43:38] \x1b[31merror\x1b[39m: \tzh:zboss:uart: --> Error: Error: 1 after 30000ms",
  '[2026-12-07 09:44:08] \x1b[31merror\x1b[39m: \tzh:zboss:driv: ==> Error: Error: {"commandId":5,"tsn":8} after 30000ms',
  "[2026-12-07 09:44:08] \x1b[31merror\x1b[39m: \tz2m: Error while starting zigbee-herdsman",
  "[2026-12-07 09:44:08] \x1b[31merror\x1b[39m: \tz2m: Failed to start zigbee-herdsman",
  "[2026-12-07 09:44:08] \x1b[31merror\x1b[39m: \tz2m: Check https://www.zigbee2mqtt.io/guide/installation/20_zigbee2mqtt-fails-to-start_crashes-runtime.html for possible solutions",
  "[2026-12-07 09:44:08] \x1b[31merror\x1b[39m: \tz2m: Exiting...",
  '[2026-12-07 09:44:08] \x1b[31merror\x1b[39m: \tz2m: Error: Failure send 5:{"version":0,"type":0,"commandId":5,"tsn":8,"payload":{"role":0}}',
  "    at <anonymous> (/app/node_modules/zigbee-herdsman/src/adapter/zboss/driver.ts:274:23)",
  "Using '/data/networks/main' as data directory",
  "[2026-12-07 09:44:10] \x1b[32minfo\x1b[39m: \tz2m: Starting Zigbee2MQTT version 2.14.2",
];

describe("startErrorFromLogs", () => {
  it("finds the cause, not the lines every failed start logs", () => {
    const cause = startErrorFromLogs(FAILED_START);
    expect(cause).toBe(
      'z2m: Error: Failure send 5:{"version":0,"type":0,"commandId":5,"tsn":8,"payload":{"role":0}}',
    );
    expect(coordinatorLinkError(cause!)).toBe(true);
  });

  it("is undefined without an error and cuts long ones", () => {
    expect(startErrorFromLogs(FAILED_START.slice(-2))).toBeUndefined();
    const long = startErrorFromLogs([
      `[2026-12-07 09:44:08] error: \tz2m: ${"x".repeat(400)}`,
    ]);
    expect(long).toHaveLength(301);
  });

  it("tells a broken coordinator link from other errors", () => {
    expect(coordinatorLinkError("zh:adapter: connect ECONNREFUSED")).toBe(true);
    expect(coordinatorLinkError("z2m: EACCES: permission denied")).toBe(false);
    expect(
      coordinatorLinkError(
        "z2m: MQTT failed to connect, exiting... (connect ECONNREFUSED 127.0.0.1:1883)",
      ),
    ).toBe(false);
  });

  it("takes the cause of the last start that logged an error", () => {
    expect(
      startErrorFromLogs([
        ...FAILED_START,
        "[2026-12-07 09:44:12] error: \tz2m: MQTT failed to connect, exiting... (connect ECONNREFUSED 127.0.0.1:1883)",
        "[2026-12-07 09:44:14] info: \tz2m: Starting Zigbee2MQTT version 2.14.2",
      ]),
    ).toBe(
      "z2m: MQTT failed to connect, exiting... (connect ECONNREFUSED 127.0.0.1:1883)",
    );
  });

  it("names no cause when the last failed start named none", () => {
    expect(
      startErrorFromLogs([
        ...FAILED_START,
        "[2026-12-07 09:45:10] error: \tz2m: Failed to start zigbee-herdsman",
        "[2026-12-07 09:45:10] error: \tz2m: Exiting...",
      ]),
    ).toBeUndefined();
  });

  it("takes the error right after Exiting, not a hint logged later", () => {
    expect(
      startErrorFromLogs([
        "[2026-12-07 09:44:08] error: \tz2m: Exiting...",
        "[2026-12-07 09:44:08] error: \tz2m: Error: No valid USB adapter found",
        "[2026-12-07 09:44:08] error: \tz2m: If this happens after updating to Zigbee2MQTT 2.0.0, see https://github.com/Koenkk/zigbee2mqtt/discussions/24364",
      ]),
    ).toBe("z2m: Error: No valid USB adapter found");
  });
});

describe("unstableNote for failed starts", () => {
  const base = { recentRestarts: 0, recentAdapterDisconnects: 0 };

  it("says it fails to start, and asks about the coordinator for espOS", () => {
    const link = { message: "Failure send 5", coordinatorLink: true };
    expect(
      unstableNote({
        ...base,
        coordinator: "espos",
        failedStarts: 3,
        startError: link,
      }),
    ).toBe(
      ", fails to start (3× in 10 min): Failure send 5; the coordinator does not answer: is it up, and is another Zigbee2MQTT using it?",
    );
    expect(
      unstableNote({
        ...base,
        coordinator: "usb",
        failedStarts: 2,
        startError: link,
      }),
    ).toBe(", fails to start (2× in 10 min): Failure send 5");
    expect(
      unstableNote({ ...base, coordinator: "espos", failedStarts: 1 }),
    ).toBe("");
  });
});

interface Run {
  net: NetworkConfig;
  phase: string;
  container?: {
    getStateDetail: () => Promise<{ state: string; restartCount?: number }>;
    getLogs: () => Promise<string[] | null>;
  };
  restartCount?: number;
  startError?: { message: string; coordinatorLink: boolean };
}

interface Internals {
  running: boolean;
  settings: ReturnType<typeof applyDefaults>;
  runs: Map<string, Run>;
  bridge:
    | {
        permitJoin: () => Promise<void>;
        renameDevice?: () => Promise<never>;
      }
    | undefined;
  networkOnline: (id: string) => boolean | undefined;
  checkStarts: (run: Run, signal: AbortSignal) => Promise<void>;
  forgetFailedStarts: () => void;
  status: () => {
    networks: {
      failedStarts: number;
      startError?: { message: string; coordinatorLink: boolean };
    }[];
  };
  permitJoin: (id: string, seconds: number) => Promise<void>;
  renameDevice: (id: string, ieee: string, name: string) => Promise<unknown>;
}

describe("the start watch", () => {
  let runner: Internals;
  let run: Run;
  let restarts: number;
  let online: boolean | undefined;
  const signal = new AbortController().signal;

  beforeEach(() => {
    const app = {
      debug: () => undefined,
      error: () => undefined,
      setPluginStatus: () => undefined,
      setPluginError: () => undefined,
    } as unknown as ServerAPI;
    runner = new ZigbeeRunner(app) as unknown as Internals;
    const settings = applyDefaults({
      networks: [{ id: "main", coordinator: "espos", esposAddress: "a1b2" }],
    });
    restarts = 2;
    online = false;
    run = {
      net: settings.networks[0]!,
      phase: "running",
      container: {
        getStateDetail: () =>
          Promise.resolve({ state: "running", restartCount: restarts }),
        getLogs: () => Promise.resolve(FAILED_START),
      },
    };
    Object.assign(runner, { running: true, settings, bridge: undefined });
    runner.runs.set("main", run);
    vi.spyOn(runner, "networkOnline").mockImplementation(() => online);
  });

  it("counts restarts while offline and reads the cause from the log", async () => {
    await runner.checkStarts(run, signal);
    expect(runner.status().networks[0]!.failedStarts).toBe(0);
    restarts = 3;
    await runner.checkStarts(run, signal);
    restarts = 5;
    await runner.checkStarts(run, signal);
    const net = runner.status().networks[0]!;
    expect(net.failedStarts).toBe(3);
    expect(net.startError?.message).toMatch(/^z2m: Error: Failure send 5/);
    expect(net.startError?.coordinatorLink).toBe(true);
  });

  it("leaves restarts while online to the bridge", async () => {
    await runner.checkStarts(run, signal);
    online = true;
    restarts = 4;
    await runner.checkStarts(run, signal);
    expect(run.restartCount).toBeUndefined();
    online = false;
    await runner.checkStarts(run, signal);
    expect(runner.status().networks[0]!.failedStarts).toBe(0);
  });

  it("forgets failed starts once Zigbee2MQTT is online, even briefly", async () => {
    await runner.checkStarts(run, signal);
    restarts = 4;
    await runner.checkStarts(run, signal);
    expect(runner.status().networks[0]!.failedStarts).toBe(2);
    // Online for a few seconds between two samples: seen on bridge/state.
    online = true;
    runner.forgetFailedStarts();
    online = false;
    restarts = 5; // the exit that ended that run
    await runner.checkStarts(run, signal);
    const net = runner.status().networks[0]!;
    expect(net.failedStarts).toBe(0);
    expect(net.startError).toBeUndefined();
  });

  it("discards a sample taken while Zigbee2MQTT came online", async () => {
    await runner.checkStarts(run, signal);
    const detail = run.container!.getStateDetail;
    run.container!.getStateDetail = async () => {
      const result = await detail();
      online = true; // bridge/state online arrives during the await
      return { ...result, restartCount: 9 };
    };
    await runner.checkStarts(run, signal);
    online = false;
    run.container!.getStateDetail = detail;
    restarts = 3;
    await runner.checkStarts(run, signal);
    expect(runner.status().networks[0]!.failedStarts).toBe(1);
  });

  it("does not keep an earlier cause when the log has none", async () => {
    await runner.checkStarts(run, signal);
    restarts = 3;
    await runner.checkStarts(run, signal);
    expect(runner.status().networks[0]!.startError).toBeDefined();
    run.container!.getLogs = () => Promise.resolve([]);
    restarts = 4;
    await runner.checkStarts(run, signal);
    expect(runner.status().networks[0]!.startError).toBeUndefined();
  });

  it("discards a sample from before a short online stretch", async () => {
    await runner.checkStarts(run, signal);
    const detail = run.container!.getStateDetail;
    run.container!.getStateDetail = async () => {
      const result = await detail();
      // Online and offline again while the sample was under way.
      online = true;
      runner.forgetFailedStarts();
      online = false;
      return result;
    };
    await runner.checkStarts(run, signal);
    run.container!.getStateDetail = detail;
    restarts = 3; // the exit that ended the healthy run
    await runner.checkStarts(run, signal);
    expect(runner.status().networks[0]!.failedStarts).toBe(0);
  });

  it("starts counting anew after a recreate", async () => {
    restarts = 7;
    await runner.checkStarts(run, signal);
    restarts = 0;
    await runner.checkStarts(run, signal);
    restarts = 1;
    await runner.checkStarts(run, signal);
    expect(runner.status().networks[0]!.failedStarts).toBe(1);
  });

  it("counts without a cause when the log cannot be read", async () => {
    run.container!.getLogs = () => Promise.reject(new Error("logs: gone"));
    await runner.checkStarts(run, signal);
    restarts = 4;
    await runner.checkStarts(run, signal);
    const net = runner.status().networks[0]!;
    expect(net.failedStarts).toBe(2);
    expect(net.startError).toBeUndefined();
    run.container!.getLogs = () => Promise.resolve(null);
    restarts = 5;
    await runner.checkStarts(run, signal);
    expect(runner.status().networks[0]!.failedStarts).toBe(3);
  });

  it("forgets failed starts after ten minutes", async () => {
    vi.useFakeTimers();
    try {
      await runner.checkStarts(run, signal);
      restarts = 4;
      await runner.checkStarts(run, signal);
      vi.advanceTimersByTime(10 * 60_000 + 1);
      expect(runner.status().networks[0]!.failedStarts).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("adds the cause to a request that got no answer, and to a rename", async () => {
    await runner.checkStarts(run, signal);
    restarts = 4;
    await runner.checkStarts(run, signal);
    runner.bridge = {
      permitJoin: () =>
        Promise.reject(
          new BridgeRequestError("Zigbee2MQTT did not answer permit_join", 504),
        ),
      renameDevice: () =>
        Promise.reject(new BridgeRequestError("Zigbee2MQTT is offline", 503)),
    };
    const pair = (await runner
      .permitJoin("main", 254)
      .catch((e: unknown) => e)) as BridgeRequestError;
    expect(pair.statusCode).toBe(504);
    expect(pair.message).toMatch(/fails to start: z2m: Error: Failure send/);
    const rename = (await runner
      .renameDevice("main", "0x1", "x")
      .catch((e: unknown) => e)) as BridgeRequestError;
    expect(rename.message).toMatch(/fails to start/);
  });

  it("adds the cause to a refused pairing request", async () => {
    await runner.checkStarts(run, signal);
    restarts = 4;
    await runner.checkStarts(run, signal);
    runner.bridge = {
      permitJoin: () =>
        Promise.reject(new BridgeRequestError("Zigbee2MQTT is offline", 503)),
    };
    const err = (await runner
      .permitJoin("main", 254)
      .catch((e: unknown) => e)) as BridgeRequestError;
    expect(err.statusCode).toBe(503);
    expect(err.message).toMatch(
      /^Zigbee2MQTT is offline; Zigbee2MQTT fails to start: z2m: Error: Failure send 5/,
    );
  });
});
