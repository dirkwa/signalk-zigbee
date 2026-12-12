import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  deviceImageUrls,
  type FetchLike,
  ImageCache,
  IMAGE_MAX_AGE_MS,
  imageFileName,
  isImageFileName,
  MISSING_RETRY_MS,
  OFFLINE_RETRY_MS,
  readDeviceIcon,
} from "../src/images.js";

const API = "/plugins/signalk-zigbee/api";
const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01,
]);

function answer(status: number, body: Buffer = PNG, withLength = true) {
  return {
    status,
    headers: { get: () => (withLength ? String(body.length) : null) },
    body: new Blob([new Uint8Array(body)]).stream(),
  };
}

function fakeFetch(respond: (url: string) => ReturnType<typeof answer>) {
  const urls: string[] = [];
  const fetch: FetchLike = (url) => {
    urls.push(url);
    return Promise.resolve(respond(url));
  };
  return { fetch, urls };
}

const offline: FetchLike = () => Promise.reject(new Error("ENOTFOUND"));

describe("imageFileName", () => {
  it("follows the Zigbee2MQTT frontend", () => {
    expect(imageFileName("SNZB-02D")).toBe("SNZB-02D.png");
    expect(imageFileName("E1524/E1810")).toBe("E1524-E1810.png");
    expect(imageFileName("TS0601_thermostat")).toBe("TS0601_thermostat.png");
    expect(imageFileName("Hue white A:60 bulb")).toBe(
      "Hue-white-A-60-bulb.png",
    );
  });
});

describe("deviceImageUrls", () => {
  it("is empty for a device without a definition", () => {
    expect(deviceImageUrls(API, "main", undefined)).toEqual([]);
    expect(deviceImageUrls(API, "main", null)).toEqual([]);
  });

  it("gives the model picture of a native device", () => {
    expect(
      deviceImageUrls(API, "main", {
        model: "SNZB-02D",
        vendor: "SONOFF",
        source: "native",
      }),
    ).toEqual([`${API}/images/devices/SNZB-02D.png`]);
  });

  it("adds the vendor logo for a device Zigbee2MQTT does not know natively", () => {
    expect(
      deviceImageUrls(API, "main", {
        model: "0x1234",
        vendor: "Acme Co",
        source: "generated",
      }),
    ).toEqual([
      `${API}/images/devices/0x1234.png`,
      `${API}/images/vendors/Acme-Co.png`,
    ]);
  });

  it("puts the device's own icon first", () => {
    expect(
      deviceImageUrls(API, "net-2", {
        model: "A",
        source: "native",
        icon: "device_icons/0a1b2c.png",
      })[0],
    ).toBe(`${API}/networks/net-2/device-icons/0a1b2c.png`);
    expect(
      deviceImageUrls(API, "main", {
        model: "A",
        source: "native",
        icon: "device_icons/0a1b2c.svg+xml",
      })[0],
    ).toBe(`${API}/networks/main/device-icons/0a1b2c.svg%2Bxml`);
    expect(
      deviceImageUrls(API, "main", {
        model: "A",
        source: "native",
        icon: "device_icons/my-device.png",
      })[0],
    ).toBe(`${API}/networks/main/device-icons/my-device.png`);
    expect(
      deviceImageUrls(API, "main", {
        model: "A",
        source: "native",
        icon: "https://example.org/x.png",
      })[0],
    ).toBe("https://example.org/x.png");
    expect(
      deviceImageUrls(API, "main", {
        model: "A",
        source: "native",
        icon: "data:image/png;base64,AAAA",
      })[0],
    ).toBe("data:image/png;base64,AAAA");
  });

  it("skips an icon it cannot show", () => {
    for (const icon of [
      "javascript:alert(1)",
      "device_icons/../../secret",
      "other/x.png",
    ]) {
      expect(
        deviceImageUrls(API, "main", { model: "A", source: "native", icon }),
      ).toEqual([`${API}/images/devices/A.png`]);
    }
  });

  it("escapes names for the URL", () => {
    expect(
      deviceImageUrls(API, "main", { model: "50%#?", source: "native" }),
    ).toEqual([`${API}/images/devices/50%25%23%3F.png`]);
  });
});

describe("isImageFileName", () => {
  it("accepts picture names only", () => {
    expect(isImageFileName("SNZB-02D.png")).toBe(true);
    expect(isImageFileName("50%#?.png")).toBe(true);
    expect(isImageFileName("../x.png")).toBe(false);
    expect(isImageFileName("a\\b.png")).toBe(false);
    expect(isImageFileName(".png")).toBe(false);
    expect(isImageFileName(".hidden.png")).toBe(false);
    expect(isImageFileName("x.svg")).toBe(false);
    expect(isImageFileName(`${"a".repeat(200)}.png`)).toBe(false);
  });
});

describe("readDeviceIcon", () => {
  const dir = mkdtempSync(join(tmpdir(), "zigbee-icons-"));
  mkdirSync(join(dir, "networks", "main", "device_icons"), {
    recursive: true,
  });
  writeFileSync(
    join(dir, "networks", "main", "device_icons", "ab12.svg"),
    "<svg/>",
  );

  it("reads an SVG icon under the name Zigbee2MQTT gives it", async () => {
    writeFileSync(
      join(dir, "networks", "main", "device_icons", "cd34.svg+xml"),
      "<svg/>",
    );
    const icon = await readDeviceIcon(dir, "main", "cd34.svg+xml");
    expect(icon?.type).toBe("image/svg+xml");
  });

  it("reads an icon set by name", async () => {
    writeFileSync(
      join(dir, "networks", "main", "device_icons", "my-device.png"),
      "png",
    );
    const icon = await readDeviceIcon(dir, "main", "my-device.png");
    expect(icon?.type).toBe("image/png");
  });

  it("reads an icon Zigbee2MQTT saved", async () => {
    const icon = await readDeviceIcon(dir, "main", "ab12.svg");
    expect(icon?.type).toBe("image/svg+xml");
    expect(icon?.body.toString()).toBe("<svg/>");
  });

  it("refuses anything outside the icon directory", async () => {
    expect(await readDeviceIcon(dir, "main", "missing.png")).toBeUndefined();
    expect(await readDeviceIcon(dir, "..", "ab12.svg")).toBeUndefined();
    expect(await readDeviceIcon(dir, "main", "../x.png")).toBeUndefined();
    expect(await readDeviceIcon(dir, "main", "ab12.txt")).toBeUndefined();
    expect(await readDeviceIcon(dir, "main", "..png")).toBeUndefined();
    expect(await readDeviceIcon(dir, "main", "a/../b.png")).toBeUndefined();
  });
});

describe("ImageCache", () => {
  const newDir = () => mkdtempSync(join(tmpdir(), "zigbee-images-"));

  it("fetches a picture once and keeps it for offline use", async () => {
    const dir = newDir();
    const { fetch, urls } = fakeFetch(() => answer(200));
    const body = await new ImageCache(dir, { fetch }).get(
      "devices",
      "E1524-E1810.png",
    );
    expect(body?.equals(PNG)).toBe(true);
    expect(urls).toEqual([
      "https://www.zigbee2mqtt.io/images/devices/E1524-E1810.png",
    ]);
    expect(readdirSync(join(dir, "devices"))).toHaveLength(1);

    const again = await new ImageCache(dir, { fetch: offline }).get(
      "devices",
      "E1524-E1810.png",
    );
    expect(again?.equals(PNG)).toBe(true);
  });

  it("asks once for concurrent requests", async () => {
    const { fetch, urls } = fakeFetch(() => answer(200));
    const cache = new ImageCache(newDir(), { fetch });
    await Promise.all([
      cache.get("vendors", "IKEA.png"),
      cache.get("vendors", "IKEA.png"),
    ]);
    expect(urls).toHaveLength(1);
  });

  it("remembers a missing picture for a day", async () => {
    let now = 1_000;
    const { fetch, urls } = fakeFetch(() => answer(404));
    const cache = new ImageCache(newDir(), { fetch, now: () => now });
    expect(await cache.get("devices", "x.png")).toBeUndefined();
    expect(await cache.get("devices", "x.png")).toBeUndefined();
    expect(urls).toHaveLength(1);
    now += MISSING_RETRY_MS;
    await cache.get("devices", "x.png");
    expect(urls).toHaveLength(2);
  });

  it("leaves zigbee2mqtt.io alone for a while when offline", async () => {
    let now = 1_000;
    let calls = 0;
    const fetch: FetchLike = () => {
      calls++;
      return Promise.reject(new Error("offline"));
    };
    const cache = new ImageCache(newDir(), { fetch, now: () => now });
    expect(await cache.get("devices", "x.png")).toBeUndefined();
    expect(await cache.get("devices", "x.png")).toBeUndefined();
    expect(calls).toBe(1);
    now += OFFLINE_RETRY_MS;
    await cache.get("devices", "x.png");
    expect(calls).toBe(2);
  });

  it("refuses a picture that is too large", async () => {
    for (const withLength of [true, false]) {
      const { fetch } = fakeFetch(() =>
        answer(
          200,
          Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024)]),
          withLength,
        ),
      );
      expect(
        await new ImageCache(newDir(), { fetch }).get("devices", "x.png"),
      ).toBeUndefined();
    }
  });

  it("refuses an answer that is not a PNG", async () => {
    const dir = newDir();
    const { fetch } = fakeFetch(() =>
      answer(200, Buffer.from("<html>login</html>")),
    );
    expect(
      await new ImageCache(dir, { fetch }).get("devices", "x.png"),
    ).toBeUndefined();
  });

  it("serves an old picture at once and refreshes it behind", async () => {
    const dir = newDir();
    const { fetch } = fakeFetch(() => answer(200));
    await new ImageCache(dir, { fetch }).get("devices", "x.png");
    const later = Date.now() + IMAGE_MAX_AGE_MS + 1;
    let release: (() => void) | undefined;
    const urls: string[] = [];
    const slow: FetchLike = (url) => {
      urls.push(url);
      return new Promise((resolve) => {
        release = () => resolve(answer(404));
      });
    };
    const cache = new ImageCache(dir, { fetch: slow, now: () => later });
    const body = await cache.get("devices", "x.png");
    expect(body?.equals(PNG)).toBe(true);
    expect(urls).toHaveLength(1);
    // A second look while the refresh hangs does not start another.
    await cache.get("devices", "x.png");
    expect(urls).toHaveLength(1);
    release?.();
  });

  it("never asks for a name that is not a picture", async () => {
    const { fetch, urls } = fakeFetch(() => answer(200));
    const cache = new ImageCache(newDir(), { fetch });
    expect(await cache.get("devices", "../../etc/passwd")).toBeUndefined();
    expect(urls).toEqual([]);
  });
});
