/**
 * signalk-zigbee — Zigbee devices in Signal K through Zigbee2MQTT.
 *
 * Runs Mosquitto and one Zigbee2MQTT container per coordinator (a local USB
 * stick or an espOS device on the network) via signalk-container, and maps
 * every paired device to Signal K paths from Zigbee2MQTT's own device
 * definitions. Writable device settings accept Signal K PUTs.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Plugin, ServerAPI } from "@signalk/server-api";
import { errMsg, type StopOptions } from "signalk-container-helper";
import {
  applyDefaults,
  CONFIG_SCHEMA,
  PLUGIN_ID,
  UI_SCHEMA,
} from "./config.js";
import { BridgeRequestError } from "./bridge.js";
import { ImageCache, isImageKind, readDeviceIcon } from "./images.js";
import { UseCoordinatorError, ZigbeeRunner } from "./runner.js";

interface RequestLike {
  params: Record<string, string>;
  body?: unknown;
}

interface ResponseLike {
  status(code: number): ResponseLike;
  json(body: unknown): unknown;
  set(field: string, value: string): ResponseLike;
  send(body: Buffer): unknown;
}

type Handler = (req: RequestLike, res: ResponseLike) => unknown;

interface PluginRouter {
  get(path: string, handler: Handler): unknown;
  post(path: string, handler: Handler): unknown;
  /** Permission registrar (Signal K ≥ 2.x); feature-detect. */
  access?(level: "readonly" | "readwrite"): PluginRouter;
}

/** The installed version, shown in the web app. */
const VERSION = (
  JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string }
).version;

/** Zigbee2MQTT's longest permit-join window. */
const MAX_PERMIT_JOIN_S = 254;
const MAX_NAME_LENGTH = 64;

/**
 * Pictures are served from the Signal K origin, so none may run script
 * when opened on its own (an uploaded SVG icon could).
 */
function sendImage(res: ResponseLike, body: Buffer, type: string): void {
  res
    .set("Content-Type", type)
    .set("X-Content-Type-Options", "nosniff")
    .set("Content-Security-Policy", "default-src 'none'; sandbox")
    .set("Cache-Control", "private, max-age=86400")
    .send(body);
}

function noImage(res: ResponseLike): void {
  // Not kept, so a picture that turns up later is shown.
  res.set("Cache-Control", "no-store").status(404).json({ error: "no image" });
}

export default function createPlugin(app: ServerAPI): Plugin {
  // Kept for the process lifetime: registerWithRouter runs once, even while
  // the plugin is disabled, and Express routes cannot be removed.
  const runner = new ZigbeeRunner(app);
  let images: ImageCache | undefined;

  const plugin: Plugin = {
    id: PLUGIN_ID,
    name: "Zigbee (Zigbee2MQTT)",
    description:
      "Zigbee sensors and switches via Zigbee2MQTT, with USB or espOS " +
      "coordinators, mapped to Signal K paths automatically.",

    schema: () => CONFIG_SCHEMA as unknown as object,
    uiSchema: () => UI_SCHEMA as unknown as object,

    start(config: object) {
      runner.start(applyDefaults((config ?? {}) as Record<string, unknown>));
    },

    async stop(options?: StopOptions) {
      await runner.stop(options);
    },

    registerWithRouter(router: unknown) {
      const pluginRouter = router as PluginRouter;
      const readonly =
        typeof pluginRouter.access === "function"
          ? pluginRouter.access("readonly")
          : pluginRouter;

      // GET /plugins/signalk-zigbee/api/status
      readonly.get("/api/status", (_req, res) => {
        res.json({ ...runner.status(), version: VERSION });
      });

      // GET /plugins/signalk-zigbee/api/images/(devices|vendors)/<name>.png
      // — a picture from zigbee2mqtt.io, kept on disk for offline use.
      readonly.get("/api/images/:kind/:file", (req, res) => {
        const kind = req.params.kind ?? "";
        const file = req.params.file ?? "";
        // Only pictures of paired devices, so a client cannot make the
        // server fetch, or remember, any name it likes.
        const url = `/plugins/${PLUGIN_ID}/api/images/${kind}/${encodeURIComponent(file)}`;
        if (
          !isImageKind(kind) ||
          !runner
            .status()
            .networks.some((net) =>
              net.devices.some((d) => d.images.includes(url)),
            )
        ) {
          noImage(res);
          return;
        }
        images ??= new ImageCache(join(app.getDataDirPath(), "image-cache"));
        images.get(kind, file).then(
          (body) => (body ? sendImage(res, body, "image/png") : noImage(res)),
          () => noImage(res),
        );
      });

      // GET /plugins/signalk-zigbee/api/networks/:id/device-icons/<file>
      // — an icon uploaded in Zigbee2MQTT, from the network's data directory.
      readonly.get("/api/networks/:id/device-icons/:file", (req, res) => {
        readDeviceIcon(
          app.getDataDirPath(),
          req.params.id ?? "",
          req.params.file ?? "",
        ).then(
          (icon) =>
            icon ? sendImage(res, icon.body, icon.type) : noImage(res),
          () => noImage(res),
        );
      });

      // GET /plugins/signalk-zigbee/api/frontend-tokens — admin only: each
      // token unlocks full control of a Zigbee network.
      pluginRouter.get("/api/frontend-tokens", (_req, res) => {
        res.json(runner.frontendTokens());
      });

      // POST /plugins/signalk-zigbee/api/networks/:id/permit-join
      // body: { "seconds": 0..254 }, default 254; 0 closes pairing.
      pluginRouter.post("/api/networks/:id/permit-join", (req, res) => {
        if (!runner.isRunning) {
          res.status(503).json({ error: `${PLUGIN_ID} is not running` });
          return;
        }
        const requested = (req.body as { seconds?: unknown } | undefined)
          ?.seconds;
        const seconds =
          typeof requested === "number" && Number.isInteger(requested)
            ? Math.min(Math.max(requested, 0), MAX_PERMIT_JOIN_S)
            : MAX_PERMIT_JOIN_S;
        runner.permitJoin(req.params.id ?? "", seconds).then(
          () => res.json({ network: req.params.id, seconds }),
          (err: unknown) =>
            res
              .status(err instanceof BridgeRequestError ? err.statusCode : 502)
              .json({ error: errMsg(err) }),
        );
      });

      // POST /plugins/signalk-zigbee/api/use-coordinator
      // body: { "serialPort": "/dev/serial/by-id/…" } or { "espos": "<id>" }
      // — makes a found stick or espOS gateway the network "main", while no
      // network is configured.
      pluginRouter.post("/api/use-coordinator", (req, res) => {
        const body = (req.body ?? {}) as {
          serialPort?: unknown;
          espos?: unknown;
        };
        let pick: { serialPort: string } | { espos: string };
        if (typeof body.serialPort === "string" && body.serialPort !== "") {
          pick = { serialPort: body.serialPort };
        } else if (typeof body.espos === "string" && body.espos !== "") {
          pick = { espos: body.espos };
        } else {
          res.status(400).json({ error: "give serialPort or espos" });
          return;
        }
        runner.useCoordinator(pick).then(
          () => res.json({ network: "main", ...pick }),
          (err: unknown) =>
            res
              .status(err instanceof UseCoordinatorError ? err.statusCode : 500)
              .json({ error: errMsg(err) }),
        );
      });

      // POST /plugins/signalk-zigbee/api/networks/:id/devices/:ieee/rename
      // body: { "name": "Salon" } — renames the device in Zigbee2MQTT.
      pluginRouter.post(
        "/api/networks/:id/devices/:ieee/rename",
        (req, res) => {
          if (!runner.isRunning) {
            res.status(503).json({ error: `${PLUGIN_ID} is not running` });
            return;
          }
          const name = (req.body as { name?: unknown } | undefined)?.name;
          if (
            typeof name !== "string" ||
            name.trim() === "" ||
            name.length > MAX_NAME_LENGTH
          ) {
            res.status(400).json({
              error: `name must be 1 to ${MAX_NAME_LENGTH} characters`,
            });
            return;
          }
          runner
            .renameDevice(req.params.id ?? "", req.params.ieee ?? "", name)
            .then(
              (result) => res.json(result),
              (err: unknown) =>
                res
                  .status(
                    err instanceof BridgeRequestError ? err.statusCode : 502,
                  )
                  .json({ error: errMsg(err) }),
            );
        },
      );
    },
  };

  return plugin;
}
