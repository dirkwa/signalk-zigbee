import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  coordinatorFromService,
  CoordinatorDiscovery,
  matchesCoordinator,
  REQUERY_FIRST_MS,
  REQUERY_MAX_MS,
  type BonjourLike,
  type MdnsService,
} from "../src/discovery.js";

const SERVICE: MdnsService = {
  name: "zb-gateway-a1b2",
  host: "zb-gateway-a1b2.local",
  port: 6638,
  addresses: ["fe80::1", "192.168.0.77"],
  txt: { id: Buffer.from("a1b2"), radio_type: "zboss" },
};

class FakeBrowser extends EventEmitter {
  queries = 0;
  update() {
    this.queries++;
  }
  stop() {}
}

function fakeBonjour() {
  const browser = new FakeBrowser();
  let onUp: ((s: MdnsService) => void) | undefined;
  const bonjour: BonjourLike = {
    find: (_opts, up) => {
      onUp = up;
      return browser;
    },
    destroy() {},
  };
  return { bonjour, announce: (s: MdnsService) => onUp?.(s), browser };
}

describe("coordinatorFromService", () => {
  it("takes the IPv4 address and the espOS id", () => {
    expect(coordinatorFromService(SERVICE, 5)).toEqual({
      name: "zb-gateway-a1b2",
      host: "zb-gateway-a1b2.local",
      address: "192.168.0.77",
      port: 6638,
      deviceId: "a1b2",
      seenAt: 5,
    });
  });

  it("ignores a service without IPv4", () => {
    expect(
      coordinatorFromService({ ...SERVICE, addresses: ["fe80::1"] }, 0),
    ).toBeUndefined();
  });
});

describe("matchesCoordinator", () => {
  const c = coordinatorFromService(SERVICE, 0)!;
  it.each(["zb-gateway-a1b2", "ZB-Gateway-A1B2.local", "a1b2", "192.168.0.77"])(
    "matches %s",
    (spec) => expect(matchesCoordinator(spec, c)).toBe(true),
  );
  it("does not match another device", () => {
    expect(matchesCoordinator("c3d4", c)).toBe(false);
  });
});

describe("CoordinatorDiscovery", () => {
  it("resolves IPv4 literals without mDNS", async () => {
    const discovery = new CoordinatorDiscovery(() => {});
    expect(await discovery.resolve("10.0.0.9")).toBe("tcp://10.0.0.9:6638");
    expect(await discovery.resolve("10.0.0.9:7000")).toBe(
      "tcp://10.0.0.9:7000",
    );
  });

  it("resolves names from mDNS and follows an address change", async () => {
    const { bonjour, announce, browser } = fakeBonjour();
    let changes = 0;
    const discovery = new CoordinatorDiscovery(
      () => changes++,
      async () => bonjour,
    );
    await discovery.start();
    expect(await discovery.resolve("a1b2.local")).toBeUndefined();

    announce(SERVICE);
    expect(await discovery.resolve("a1b2")).toBe("tcp://192.168.0.77:6638");
    announce(SERVICE);
    expect(changes).toBe(1);

    browser.emit("srv-update", { ...SERVICE, addresses: ["192.168.0.80"] });
    expect(changes).toBe(2);
    expect(await discovery.resolve("zb-gateway-a1b2")).toBe(
      "tcp://192.168.0.80:6638",
    );
    discovery.stop();
  });

  it("releases the socket when stopped while starting", async () => {
    let destroyed = 0;
    let finishImport: (b: BonjourLike) => void = () => {};
    const discovery = new CoordinatorDiscovery(
      () => {},
      () => new Promise<BonjourLike>((resolve) => (finishImport = resolve)),
    );
    const starting = discovery.start();
    discovery.stop();
    finishImport({
      find: () => {
        throw new Error("must not browse after stop");
      },
      destroy: () => destroyed++,
    });
    await starting;
    expect(destroyed).toBe(1);
  });

  it("shares one start between concurrent callers", async () => {
    let created = 0;
    let browsing = 0;
    const discovery = new CoordinatorDiscovery(
      () => {},
      async () => {
        created++;
        return {
          find: () => {
            browsing++;
            return new FakeBrowser();
          },
          destroy() {},
        };
      },
    );
    await Promise.all([discovery.start(), discovery.start()]);
    expect([created, browsing]).toEqual([1, 1]);
    discovery.stop();
  });

  it("does not revive a start that a stop and restart overtook", async () => {
    const pending: ((b: BonjourLike) => void)[] = [];
    let browsing = 0;
    let destroyed = 0;
    const bonjour = (): BonjourLike => ({
      find: () => {
        browsing++;
        return new FakeBrowser();
      },
      destroy: () => destroyed++,
    });
    const discovery = new CoordinatorDiscovery(
      () => {},
      () => new Promise<BonjourLike>((resolve) => pending.push(resolve)),
    );
    const first = discovery.start();
    discovery.stop();
    const second = discovery.start();
    pending[1]!(bonjour());
    pending[0]!(bonjour());
    await Promise.all([first, second]);
    expect(browsing).toBe(1);
    expect(destroyed).toBe(1);
    discovery.stop();
    expect(destroyed).toBe(2);
  });

  describe("asking again", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    async function started() {
      vi.useFakeTimers();
      const fake = fakeBonjour();
      const discovery = new CoordinatorDiscovery(
        () => {},
        async () => fake.bonjour,
      );
      await discovery.start();
      return { discovery, ...fake };
    }

    it("asks after a second, then twice as long each time", async () => {
      const { discovery, browser } = await started();
      await vi.advanceTimersByTimeAsync(REQUERY_FIRST_MS - 1);
      expect(browser.queries).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(browser.queries).toBe(1);
      await vi.advanceTimersByTimeAsync(2 * REQUERY_FIRST_MS);
      expect(browser.queries).toBe(2);
      await vi.advanceTimersByTimeAsync(4 * REQUERY_FIRST_MS - 1);
      expect(browser.queries).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(browser.queries).toBe(3);
      discovery.stop();
    });

    it("asks at most once an hour", async () => {
      const { discovery, browser } = await started();
      // 1 s + 2 s + … + 2048 s, then 3600 s instead of 4096 s.
      await vi.advanceTimersByTimeAsync((2 ** 12 - 1) * REQUERY_FIRST_MS);
      expect(browser.queries).toBe(12);
      await vi.advanceTimersByTimeAsync(REQUERY_MAX_MS - 1);
      expect(browser.queries).toBe(12);
      await vi.advanceTimersByTimeAsync(1);
      expect(browser.queries).toBe(13);
      await vi.advanceTimersByTimeAsync(REQUERY_MAX_MS);
      expect(browser.queries).toBe(14);
      discovery.stop();
    });

    it("stops asking when stopped", async () => {
      const { discovery, browser } = await started();
      await vi.advanceTimersByTimeAsync(REQUERY_FIRST_MS);
      discovery.stop();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(10 * REQUERY_MAX_MS);
      expect(browser.queries).toBe(1);
    });

    it("starts over after a restart, with one timer", async () => {
      const { discovery, browser } = await started();
      await vi.advanceTimersByTimeAsync(REQUERY_FIRST_MS);
      discovery.stop();
      // The fake hands out the same browser again.
      await discovery.start();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(REQUERY_FIRST_MS);
      expect(browser.queries).toBe(2);
      await vi.advanceTimersByTimeAsync(2 * REQUERY_FIRST_MS);
      expect(browser.queries).toBe(3);
      discovery.stop();
    });

    it("keeps asking when a query cannot be sent", async () => {
      const { discovery, browser } = await started();
      browser.update = () => {
        browser.queries++;
        throw new Error("socket closed");
      };
      await vi.advanceTimersByTimeAsync(3 * REQUERY_FIRST_MS);
      expect(browser.queries).toBe(2);
      discovery.stop();
    });
  });
});
