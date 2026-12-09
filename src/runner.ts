/**
 * Lifecycle: one Mosquitto broker, one Zigbee2MQTT container per enabled
 * network, the MQTT bridge, and mDNS discovery when an espOS coordinator is
 * configured.
 */

import { setTimeout as delay } from "node:timers/promises";
import type { ServerAPI } from "@signalk/server-api";
import {
  errMsg,
  listHostSerialDevices,
  DEVICE_WATCH_INTERVAL_MS,
  ManagedContainer,
  probeHostDevice,
  resolveMount,
  startSafely,
  waitForContainerManager,
  watchHostDevice,
  type ContainerManagerApi,
  type DeviceWatchEvent,
  type HostDeviceWatch,
  type HostMount,
  type StopOptions,
} from "signalk-container-helper";
import {
  BridgeRequestError,
  RECENT_MS,
  unstableNote,
  ZigbeeBridge,
  type NetworkStatus,
} from "./bridge.js";
import {
  applyDefaults,
  baseTopic,
  isSerialDirectory,
  MOSQUITTO_IMAGE,
  PLUGIN_ID,
  validate,
  z2mImage,
  type NetworkConfig,
  type Settings,
} from "./config.js";
import { describeSticks, findSticks, type UsbStick } from "./coordinators.js";
import {
  CoordinatorDiscovery,
  matchesCoordinator,
  type Coordinator,
} from "./discovery.js";
import {
  COORDINATOR_DEVICE,
  ensureZ2mFiles,
  enumPathsFile,
  mosquittoContainer,
  MOSQUITTO_CONTAINER,
  MOSQUITTO_DATA_MOUNT,
  mqttServer,
  redactUrl,
  writeMosquittoFiles,
  z2mContainer,
  z2mContainerName,
  Z2M_CONTAINER_PREFIX,
  containerGone,
  coordinatorLinkError,
  describeDelay,
  exitCheckNeeded,
  isCharacterDevice,
  nextRetryAt,
  recoveryEstablished,
  recreateDeferred,
  startErrorFromLogs,
  startRetryDelayMs,
  usbCoordinatorProblem,
  type CoordinatorAccess,
} from "./stack.js";
import { settledWithin, untilAborted } from "./wait.js";

function unpluggedMessage(serialPort: string): string {
  return `${serialPort} is unplugged; Zigbee2MQTT starts when it is plugged in`;
}

/** The note `retryIfFailed` adds to a failed start's message. */
const RETRY_NOTE = /; trying again in .*$/;

/** Group owning USB serial nodes on Debian-family hosts. */
const SERIAL_GROUP = "dialout";
/** Enough of the container log to reach back past one failed start. */
const LOG_LINES_FOR_START_ERROR = 150;
const MANAGER_TIMEOUT_MS = 120_000;
const STOP_ATTEMPTS = 3;
const STOP_RETRY_MS = 10_000;
/**
 * How long stopping waits for a stick step in progress. A recreate cannot be
 * cancelled once signalk-container runs it; the container's own stop queues
 * behind it, so stopping need not wait for it to the end.
 */
const STICK_WORK_STOP_MS = 15_000;
/**
 * How often to look for a Zigbee stick while no network is configured. Each
 * look starts a short-lived container under a containerized Signal K.
 */
const STICK_SEARCH_INTERVAL_MS = 60_000;

export type NetworkPhase =
  "starting" | "running" | "waiting" | "error" | "disabled";

interface NetworkRun {
  net: NetworkConfig;
  phase: NetworkPhase;
  message?: string;
  container?: ManagedContainer;
  /** The coordinator address the running container was started with. */
  serialPort?: string;
  /** Token for the Zigbee2MQTT web interface. */
  frontendToken?: string;
  /** USB networks: follows the stick being unplugged and plugged back in. */
  watch?: HostDeviceWatch;
  /** USB networks: looks for a Zigbee2MQTT container that exited. */
  exitCheck?: ReturnType<typeof setInterval>;
  /** USB networks: the stick handling in progress, one step at a time. */
  stickWork?: Promise<void>;
  /** Recreates by the exit check that failed in a row. */
  exitFailures?: number;
  /** No exit-check recreate before this time (ms since epoch). */
  exitRetryAt?: number;
  /** The container's first start, which an unplug stop must not overtake. */
  starting?: Promise<unknown>;
  /** espOS networks: starts that failed in a row. */
  startFailures?: number;
  /** espOS networks: the next try of a failed start, while it waits. */
  startRetry?: ReturnType<typeof setTimeout>;
  /**
   * espOS networks: the coordinator address of the last start, kept even
   * when that start failed before `serialPort` was set.
   */
  triedAddress?: string;
  /** Watches the container's restart count while Zigbee2MQTT is offline. */
  startWatch?: ReturnType<typeof setInterval>;
  /** The restart count last seen while offline; unset while online. */
  restartCount?: number;
  /** When the restart count rose while offline (monotonic ms). */
  failedStarts?: number[];
  /** The cause of the last failed start, from the container log. */
  startError?: { message: string; coordinatorLink: boolean };
  /** Reports again once the last failed start drops out of the window. */
  startExpiry?: ReturnType<typeof setTimeout>;
  /** The container manager reports no restart count (signalk-container < 1.31). */
  noRestartCount?: boolean;
  /**
   * Bumped whenever the runner starts or recreates the container, so a
   * sample taken across that does not set the new container's baseline.
   */
  containerGeneration?: number;
}

export interface NetworkReport {
  id: string;
  /** False when Zigbee2MQTT runs elsewhere and the plugin only reads it. */
  managed: boolean;
  coordinator: NetworkConfig["coordinator"];
  phase: NetworkPhase;
  message?: string;
  image: string;
  frontendPort: number;
  baseTopic: string;
  coordinatorAddress?: string;
  online?: boolean;
  /** When Zigbee2MQTT went offline, while it is (ISO time), if seen. */
  offlineSince?: string;
  /** Zigbee2MQTT's returns from offline in the last ten minutes. */
  recentRestarts: number;
  /** Zigbee2MQTT's lost coordinator connections in the last ten minutes. */
  recentAdapterDisconnects: number;
  /** Failed Zigbee2MQTT starts in the last ten minutes, while offline. */
  failedStarts: number;
  /** The cause of the last failed start, while starts fail. */
  startError?: { message: string; coordinatorLink: boolean };
  /** The error Zigbee2MQTT logged right before it last went offline. */
  offlineReason?: { message: string; at: string };
  /** Seconds until pairing closes; absent while it is closed. */
  pairingSeconds?: number;
  devices: NetworkStatus["devices"];
}

export interface StatusReport {
  running: boolean;
  problems: string[];
  brokerConnected: boolean;
  networks: NetworkReport[];
  /** espOS coordinators seen on mDNS that no network uses yet. */
  discovered: Coordinator[];
  /**
   * Zigbee sticks plugged into the host, listed while no network is
   * configured. The user picks one in the web app (`useCoordinator`).
   */
  usbSticks: UsbStick[];
}

export class ZigbeeRunner {
  private settings: Settings | undefined;
  private problems: string[] = [];
  private abort: AbortController | undefined;
  private manager: ContainerManagerApi | undefined;
  private mount: HostMount | undefined;
  private broker: ManagedContainer | undefined;
  private bridge: ZigbeeBridge | undefined;
  private discovery: CoordinatorDiscovery | undefined;
  private runs = new Map<string, NetworkRun>();
  /** Serializes espOS (re)starts triggered by discovery. */
  private esposChain: Promise<void> = Promise.resolve();
  /** Serializes broker config writes, which cannot be cancelled once begun. */
  private configWrite: Promise<void> = Promise.resolve();
  private running = false;
  private usbSticks: UsbStick[] = [];
  /** A `useCoordinator` is saving; a second pick would overwrite it. */
  private choosing = false;
  private stickSearch: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly app: ServerAPI) {}

  get isRunning(): boolean {
    return this.running;
  }

  start(settings: Settings): void {
    // Signal K calls stop() first; abort here too, so an overlapping
    // start-up can never pass its own checks.
    this.abort?.abort();
    this.abort = undefined;
    // The previous run's stick handler may still be stopping its container;
    // this run's container must not start before it is done.
    const settled = Promise.all(
      [...this.runs.values()].map((run) => this.stopWatching(run)),
    );
    clearInterval(this.stickSearch);
    this.stickSearch = undefined;
    this.usbSticks = [];
    this.running = true;
    this.settings = settings;
    this.runs = new Map(
      settings.networks.map((net) => [
        net.id,
        { net, phase: net.enabled ? "starting" : "disabled" },
      ]),
    );
    this.problems = validate(settings);
    if (this.problems.length > 0) {
      this.app.setPluginError(this.problems.join(" "));
      this.app.debug(`not starting: ${this.problems.join(" ")}`);
      const pickedDirectory = settings.networks.some(
        (net) =>
          net.enabled &&
          net.coordinator === "usb" &&
          isSerialDirectory(net.serialPort),
      );
      if (pickedDirectory) {
        const abort = new AbortController();
        this.abort = abort;
        void this.offerSticks(abort.signal);
      }
      return;
    }
    if (settings.networks.every((net) => !net.enabled)) {
      this.progress("No Zigbee network configured yet");
    }
    const abort = new AbortController();
    this.abort = abort;
    // A previous run's queued reconciles bail out on their aborted signal;
    // this run must not wait behind them.
    this.esposChain = Promise.resolve();
    startSafely(this.app, () =>
      settled
        .then(() => this.bringUp(settings, abort.signal))
        .catch((err: unknown) => {
          // startSafely only sets the status line, which needs an admin login
          // to read; keep a trace in the server log as well.
          if (!abort.signal.aborted) {
            this.app.error(`start-up failed: ${errMsg(err)}`);
          }
          throw err;
        }),
    );
  }

  async stop(options?: StopOptions): Promise<void> {
    this.running = false;
    this.abort?.abort();
    this.abort = undefined;
    clearInterval(this.stickSearch);
    this.stickSearch = undefined;
    for (const run of this.runs.values()) {
      await this.stopWatching(run);
    }
    this.discovery?.stop();
    this.discovery = undefined;
    await this.bridge?.stop();
    this.bridge = undefined;
    for (const run of this.runs.values()) {
      await run.container?.stop(options);
    }
    await this.broker?.stop(options);
    this.broker = undefined;
  }

  status(): StatusReport {
    const bridgeStatus = new Map(
      (this.bridge?.status() ?? []).map((s) => [s.id, s]),
    );
    const used = [...this.runs.values()]
      .map((run) => run.serialPort)
      .filter((port): port is string => port !== undefined);
    return {
      running: this.running,
      problems: this.problems,
      brokerConnected: this.bridge?.isConnected ?? false,
      networks: [...this.runs.values()].map((run) => {
        const live = bridgeStatus.get(run.net.id);
        const managed = this.settings?.manageContainers ?? true;
        return {
          id: run.net.id,
          managed,
          coordinator: run.net.coordinator,
          phase: run.phase,
          message: run.message,
          image: `${z2mImage(run.net).image}:${z2mImage(run.net).tag}`,
          frontendPort: run.net.frontendPort,
          baseTopic: baseTopic(run.net.id),
          // Without managed containers, the configured espOS address is all
          // the plugin knows of the coordinator.
          coordinatorAddress:
            run.serialPort ??
            (managed || run.net.coordinator !== "espos"
              ? undefined
              : run.net.esposAddress || undefined),
          online: live?.online,
          offlineSince: live?.offlineSince,
          recentRestarts: live?.recentRestarts ?? 0,
          recentAdapterDisconnects: live?.recentAdapterDisconnects ?? 0,
          ...this.recentFailedStarts(run),
          offlineReason: live?.offlineReason,
          pairingSeconds: live?.pairingSeconds,
          devices: live?.devices ?? [],
        };
      }),
      discovered: (this.discovery?.list() ?? []).filter(
        (c) => !used.includes(`tcp://${c.address}:${c.port}`),
      ),
      usbSticks: this.usbSticks,
    };
  }

  permitJoin(networkId: string, seconds: number): Promise<void> {
    if (this.bridge === undefined) {
      return Promise.reject(new Error("not started"));
    }
    return this.withStartCause(
      networkId,
      this.bridge.permitJoin(networkId, seconds),
    );
  }

  /**
   * While starts fail, the bridge only knows that Zigbee2MQTT is offline,
   * or that it did not answer when it never was online: add the cause.
   */
  private withStartCause<T>(
    networkId: string,
    request: Promise<T>,
  ): Promise<T> {
    return request.catch((err: unknown) => {
      const run = this.runs.get(networkId);
      const cause =
        run === undefined ? undefined : this.recentFailedStarts(run);
      if (
        err instanceof BridgeRequestError &&
        (err.statusCode === 503 || err.statusCode === 504) &&
        cause?.startError !== undefined
      ) {
        throw new BridgeRequestError(
          `${err.message}; Zigbee2MQTT fails to start: ${cause.startError.message}`,
          err.statusCode,
        );
      }
      throw err;
    });
  }

  renameDevice(
    networkId: string,
    ieeeAddress: string,
    name: string,
  ): Promise<{ friendlyName: string; basePath: string }> {
    if (this.bridge === undefined) {
      return Promise.reject(new Error("not started"));
    }
    return this.withStartCause(
      networkId,
      this.bridge.renameDevice(networkId, ieeeAddress, name),
    );
  }

  /** Web interface tokens of the networks started so far, by network id. */
  frontendTokens(): Record<string, string> {
    const tokens: Record<string, string> = {};
    for (const run of this.runs.values()) {
      if (run.frontendToken !== undefined)
        tokens[run.net.id] = run.frontendToken;
    }
    return tokens;
  }

  private async bringUp(
    settings: Settings,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return;
    if (!settings.manageContainers) {
      this.connectExternal(settings);
      return;
    }
    const { manager, runtime } = await waitForContainerManager({
      timeoutMs: MANAGER_TIMEOUT_MS,
      signal,
      onWaiting: (phase) =>
        this.progress(
          phase === "manager"
            ? "Waiting for signalk-container"
            : "Waiting for the container runtime",
        ),
    });
    if (signal.aborted) return;
    if (manager === undefined) {
      throw new Error("signalk-container is not installed or not enabled");
    }
    if (runtime === null) {
      throw new Error("signalk-container found no podman or docker");
    }
    this.manager = manager;

    if (settings.networks.length === 0) {
      await this.lookForSticks(signal);
      if (signal.aborted) return;
      // Browsing mDNS never connects to a coordinator, so gateways can be
      // offered next to sticks.
      const discovery = new CoordinatorDiscovery(() => this.report());
      this.discovery = discovery;
      await discovery.start();
      if (signal.aborted) {
        discovery.stop();
        if (this.discovery === discovery) this.discovery = undefined;
        return;
      }
      let searching = false;
      this.stickSearch = setInterval(() => {
        if (searching || signal.aborted) return;
        searching = true;
        void this.lookForSticks(signal).finally(() => {
          searching = false;
        });
      }, STICK_SEARCH_INTERVAL_MS);
      // Port 1883 stays free until there is a network to serve: the plugin is
      // enabled on install, and the boat may already run its own broker.
      await this.stopOrphans(manager, settings);
      if (signal.aborted) return;
      this.report();
      return;
    }

    this.progress("Preparing the data directory");
    const hostDir = this.app.getDataDirPath();
    const mount = await resolveMount(manager, {
      containerPath: "/data",
      hostPath: hostDir,
    });
    const brokerMount = await resolveMount(manager, {
      containerPath: MOSQUITTO_DATA_MOUNT,
      hostPath: hostDir,
    });
    // A newer run owns the broker config and these fields from here on.
    if (signal.aborted) return;
    this.mount = mount;
    // Queued behind an older run's write that was already under way, and
    // checked again once it is this run's turn.
    const write = this.configWrite.then(() =>
      signal.aborted
        ? undefined
        : writeMosquittoFiles(hostDir, settings, brokerMount.containerPath),
    );
    this.configWrite = write.catch(() => undefined);
    await write;
    if (signal.aborted) return;

    this.progress("Starting the MQTT broker");
    this.broker = new ManagedContainer({
      app: this.app,
      pluginId: PLUGIN_ID,
      name: MOSQUITTO_CONTAINER,
      image: MOSQUITTO_IMAGE,
      defaultTag: settings.mosquittoTag,
      buildConfig: (tag) => mosquittoContainer(settings, tag, brokerMount),
      quiet: true,
    });
    await this.broker.start(settings.mosquittoTag, { signal });
    if (signal.aborted) return;

    this.startBridge(settings);

    await this.stopOrphans(manager, settings);
    if (signal.aborted) return;

    const enabled = settings.networks.filter((net) => net.enabled);
    if (enabled.some((net) => net.coordinator === "espos")) {
      const discovery = new CoordinatorDiscovery(() =>
        this.onDiscoveryChange(),
      );
      this.discovery = discovery;
      await discovery.start();
      if (signal.aborted) {
        // stop() may have run before this instance existed; release it
        // here, and leave a newer run's discovery alone.
        discovery.stop();
        if (this.discovery === discovery) this.discovery = undefined;
        return;
      }
    }

    for (const net of enabled.filter((n) => n.coordinator === "usb")) {
      await this.startUsbNetwork(net, signal);
    }
    // Coordinators mDNS has not announced yet wait in "waiting"; their
    // announcement triggers onDiscoveryChange, which starts them. Queued
    // behind any reconcile an announcement started during the USB start-up,
    // so no espOS network is started twice.
    const reconcile = this.esposChain.then(() => this.reconcileEspos(signal));
    this.esposChain = reconcile.catch(() => undefined);
    await reconcile;
    this.report();
  }

  private startBridge(settings: Settings): void {
    this.bridge = new ZigbeeBridge(this.app, {
      url: mqttServer(settings),
      networks: settings.networks
        .filter((net) => net.enabled)
        .map((net) => ({ id: net.id, baseTopic: baseTopic(net.id) })),
      pathTemplate: settings.pathTemplate,
      overrides: settings.devices,
      onChange: () => {
        this.forgetFailedStarts();
        this.report();
      },
      managed: settings.manageContainers,
      enumPaths: enumPathsFile(this.app.getDataDirPath()),
    });
    this.bridge.start();
  }

  /**
   * Broker and Zigbee2MQTT run elsewhere: no containers, no stick search and
   * no mDNS, only the bridge. Each enabled network counts as running; its
   * Zigbee2MQTT's own bridge/state tells whether it is online.
   */
  private connectExternal(settings: Settings): void {
    this.progress(`Connecting to ${redactUrl(settings.brokerUrl)}`);
    this.startBridge(settings);
    for (const net of settings.networks.filter((n) => n.enabled)) {
      this.setPhase(net.id, "running");
    }
    this.report();
  }

  /** Zigbee2MQTT containers for networks that were removed or disabled. */
  private async stopOrphans(
    manager: ContainerManagerApi,
    settings: Settings,
  ): Promise<void> {
    const wanted = new Set(
      settings.networks
        .filter((net) => net.enabled)
        .map((net) => z2mContainerName(net.id)),
    );
    let containers;
    try {
      containers = await manager.listContainers();
    } catch (err) {
      this.app.debug(`listing containers failed: ${errMsg(err)}`);
      return;
    }
    for (const info of containers) {
      const name = info.unprefixedName;
      if (name === undefined || !name.startsWith(Z2M_CONTAINER_PREFIX))
        continue;
      if (wanted.has(name) || info.state !== "running") continue;
      this.app.debug(`stopping ${name}: its network is no longer configured`);
      await manager.stop(name).catch((err: unknown) => {
        this.app.error(`could not stop ${name}: ${errMsg(err)}`);
      });
    }
  }

  private async startUsbNetwork(
    net: NetworkConfig,
    signal: AbortSignal,
  ): Promise<void> {
    let groups = [SERIAL_GROUP];
    let onHost: boolean | undefined;
    try {
      const probe = await probeHostDevice(this.manager!, net.serialPort);
      onHost = probe?.exists;
      if (probe?.groups.length) groups = probe.groups;
    } catch (err) {
      // The probe only refines the group; without it the usual group is
      // tried (older signalk-container, or the host could not be read).
      this.app.debug(`probing ${net.serialPort} failed: ${errMsg(err)}`);
    }
    if (signal.aborted) return;
    const problem = usbCoordinatorProblem(
      net.serialPort,
      onHost,
      isCharacterDevice(net.serialPort),
    );
    if (problem !== undefined && onHost !== false) {
      this.app.error(`${net.id}: ${problem}`);
      this.setPhase(net.id, "error", problem);
      // Watched as absent, so the network is tried again once the host
      // probe reports the stick, say after it is plugged in.
      this.watchStick(net, true, signal);
      return;
    }
    this.watchStick(net, onHost === false, signal);
    if (onHost === false) {
      this.setPhase(net.id, "waiting", unpluggedMessage(net.serialPort));
      return;
    }
    await this.startNetwork(
      net,
      {
        serialPort: COORDINATOR_DEVICE,
        devices: [`${net.serialPort}:${COORDINATOR_DEVICE}`],
        groupAdd: groups,
      },
      signal,
    );
  }

  /**
   * Lists the host's Zigbee sticks next to a configuration problem, so a user
   * who chose the by-id directory sees which link inside it to pick.
   */
  private async offerSticks(signal: AbortSignal): Promise<void> {
    let sticks: UsbStick[];
    try {
      const { manager } = await waitForContainerManager({
        timeoutMs: MANAGER_TIMEOUT_MS,
        signal,
      });
      if (signal.aborted || manager === undefined) return;
      const paths = await listHostSerialDevices(manager);
      if (signal.aborted || paths === null) return;
      sticks = findSticks(paths);
    } catch (err) {
      if (!signal.aborted) {
        this.app.debug(`listing USB serial devices failed: ${errMsg(err)}`);
      }
      return;
    }
    if (sticks.length === 0) return;
    this.usbSticks = sticks;
    this.app.setPluginError(
      `${this.problems.join(" ")} Zigbee sticks found: ${describeSticks(sticks)}.`,
    );
  }

  /** With no network configured, lists the Zigbee sticks on the host. */
  private async lookForSticks(signal: AbortSignal): Promise<void> {
    if (this.manager === undefined) return;
    let paths: string[] | null;
    try {
      paths = await listHostSerialDevices(this.manager);
    } catch (err) {
      this.app.debug(`listing USB serial devices failed: ${errMsg(err)}`);
      return;
    }
    if (signal.aborted || paths === null) return;
    this.usbSticks = findSticks(paths);
    this.report();
  }

  /**
   * Makes the stick or espOS gateway the user picked the "main" network:
   * saved to the plugin configuration, then started. Never done unasked:
   * Zigbee2MQTT forms a new network on the coordinator, which ends any
   * network another program kept there.
   */
  async useCoordinator(
    pick: { serialPort: string } | { espos: string },
  ): Promise<void> {
    const settings = this.settings;
    const signal = this.abort?.signal;
    if (!this.running || settings === undefined || signal === undefined) {
      throw new UseCoordinatorError(503, `${PLUGIN_ID} is not running`);
    }
    if (settings.networks.length > 0 || this.choosing) {
      throw new UseCoordinatorError(409, "a network is already configured");
    }
    let network: Record<string, unknown>;
    let what: string;
    if ("serialPort" in pick) {
      const stick = this.usbSticks.find(
        (s) => s.serialPort === pick.serialPort,
      );
      if (stick === undefined) {
        throw new UseCoordinatorError(
          404,
          `no Zigbee stick at ${pick.serialPort}`,
        );
      }
      network = { id: "main", coordinator: "usb", ...stick };
      what = `Zigbee stick ${stick.serialPort} (${stick.adapter})`;
    } else {
      const found = (this.discovery?.list() ?? []).find((c) =>
        matchesCoordinator(pick.espos, c),
      );
      if (found === undefined) {
        throw new UseCoordinatorError(
          404,
          `no espOS coordinator ${pick.espos} on mDNS`,
        );
      }
      network = {
        id: "main",
        coordinator: "espos",
        esposAddress: found.deviceId ?? found.name,
      };
      what = `espOS coordinator ${found.name} (${found.address})`;
    }
    const adopted = applyDefaults({ ...settings, networks: [network] });
    // Held until start() has the new network, so a second pick finds it.
    this.choosing = true;
    try {
      try {
        await new Promise<void>((resolve, reject) => {
          this.app.savePluginOptions(adopted, (err) => {
            if (err) reject(err);
            else resolve();
          });
        });
      } catch (err) {
        this.app.error(`saving the Zigbee network failed: ${errMsg(err)}`);
        throw err;
      }
      if (signal.aborted) return;
      this.app.debug(`using ${what} as network main`);
      // start() expects stop() to have run.
      this.discovery?.stop();
      this.discovery = undefined;
      const bridge = this.bridge;
      await bridge?.stop();
      // A start() during the await owns this.bridge now, maybe with a new one.
      if (signal.aborted) return;
      if (this.bridge === bridge) this.bridge = undefined;
      this.start(adopted);
    } finally {
      this.choosing = false;
    }
  }

  /**
   * Zigbee2MQTT exits when its stick is pulled and the runtime restarts it
   * against a node that is gone; a stick plugged back in may get another
   * node, which the old container never sees. So the container is stopped
   * while the stick is out and recreated when it is back, or when it stays
   * offline with the stick plugged in.
   */
  private watchStick(
    net: NetworkConfig,
    absent: boolean,
    signal: AbortSignal,
  ): void {
    const run = this.runs.get(net.id);
    if (run === undefined || run.watch !== undefined || !this.manager) return;
    run.watch = watchHostDevice({
      manager: this.manager,
      path: net.serialPort,
      initiallyAbsent: absent,
      isStarted: () => run.container !== undefined,
      isHealthy: () => this.networkOnline(net.id),
      onEvent: (event) =>
        this.queueStickWork(run, () => this.onStickEvent(run, event, signal)),
      debug: (msg) => {
        this.app.debug(msg);
      },
    });
    // The watch only sees a stick that was gone when it looked. A drop
    // shorter than its interval can still leave the container exited: the
    // runtime restarted it while the node was missing, the create failed,
    // and the runtime does not try again.
    let checking = false;
    run.exitCheck = setInterval(() => {
      if (checking || signal.aborted) return;
      checking = true;
      void this.queueStickWork(run, () => this.restartIfExited(run, signal))
        .catch((err: unknown) => {
          this.app.debug(`${net.id}: container check failed: ${errMsg(err)}`);
        })
        .finally(() => {
          checking = false;
        });
    }, DEVICE_WATCH_INTERVAL_MS);
  }

  /**
   * Whether Zigbee2MQTT reports the network online; undefined while the
   * bridge is not connected, since its last report may be stale then.
   */
  private networkOnline(networkId: string): boolean | undefined {
    if (this.bridge?.isConnected !== true) return undefined;
    return (
      this.bridge.status().find((s) => s.id === networkId)?.online === true
    );
  }

  private queueStickWork(
    run: NetworkRun,
    work: () => Promise<void>,
  ): Promise<void> {
    const next = (run.stickWork ?? Promise.resolve()).then(work);
    run.stickWork = next.catch(() => undefined);
    return next;
  }

  /** Failed starts in the window, and their cause, while offline. */
  private recentFailedStarts(run: NetworkRun): {
    failedStarts: number;
    startError?: { message: string; coordinatorLink: boolean };
  } {
    if (this.networkOnline(run.net.id) === true) return { failedStarts: 0 };
    const times = run.failedStarts ?? [];
    const now = performance.now();
    while (times.length > 0 && times[0]! < now - RECENT_MS) times.shift();
    return times.length > 0
      ? { failedStarts: times.length, startError: run.startError }
      : { failedStarts: 0 };
  }

  /**
   * After a start or recreate, the container may be a new one counting from
   * 0, or a kept one with restarts from long ago: the next sample sets the
   * baseline either way. A failed start before that sample goes uncounted,
   * which the threshold of two absorbs.
   */
  private newContainer(run: NetworkRun): void {
    run.containerGeneration = (run.containerGeneration ?? 0) + 1;
    run.restartCount = undefined;
  }

  /**
   * Zigbee2MQTT that is online started fine: its later exits are restarts,
   * which the bridge counts, and earlier failed starts are over. Called on
   * every bridge change, so even a short online stretch between two samples
   * moves the baseline.
   */
  private forgetFailedStarts(): void {
    for (const run of this.runs.values()) {
      if (this.networkOnline(run.net.id) !== true) continue;
      run.restartCount = undefined;
      run.failedStarts = undefined;
      run.startError = undefined;
      clearTimeout(run.startExpiry);
      run.startExpiry = undefined;
      // A sample still under way saw the run that just came online.
      run.containerGeneration = (run.containerGeneration ?? 0) + 1;
    }
  }

  /**
   * Reports again when the oldest failed start leaves the window, then
   * for the next one, so the status line counts down with the web app.
   */
  private scheduleStartExpiry(run: NetworkRun): void {
    clearTimeout(run.startExpiry);
    run.startExpiry = undefined;
    const times = run.failedStarts ?? [];
    const now = performance.now();
    while (times.length > 0 && times[0]! < now - RECENT_MS) times.shift();
    const oldest = times[0];
    if (oldest === undefined) return;
    const wait = Math.max(0, oldest + RECENT_MS - now) + 1000;
    run.startExpiry = setTimeout(() => {
      run.startExpiry = undefined;
      this.report();
      this.scheduleStartExpiry(run);
    }, wait);
    run.startExpiry.unref?.();
  }

  /**
   * A Zigbee2MQTT that fails during start-up never reaches MQTT, so the
   * bridge sees only a retained offline. Its container restarts after each
   * failure, so a rising restart count while offline counts failed starts,
   * and the container log says why. Sampled only while offline.
   */
  private watchStarts(run: NetworkRun, signal: AbortSignal): void {
    if (run.startWatch !== undefined || run.container === undefined) return;
    let checking = false;
    run.startWatch = setInterval(() => {
      if (checking || signal.aborted) return;
      checking = true;
      void this.checkStarts(run, signal)
        .catch((err: unknown) => {
          this.app.debug(`${run.net.id}: start check failed: ${errMsg(err)}`);
        })
        .finally(() => {
          checking = false;
        });
    }, DEVICE_WATCH_INTERVAL_MS);
  }

  private async checkStarts(
    run: NetworkRun,
    signal: AbortSignal,
  ): Promise<void> {
    const container = run.container;
    if (container === undefined || run.noRestartCount === true) return;
    // A stopped container (a stick unplugged, say) has nothing to count.
    if (run.phase !== "running") return;
    if (this.networkOnline(run.net.id) === true) {
      this.forgetFailedStarts();
      return;
    }
    const generation = run.containerGeneration;
    const { state, restartCount } = await container.getStateDetail();
    // Online meanwhile, or the container is being or was replaced: stale.
    if (
      signal.aborted ||
      run.containerGeneration !== generation ||
      run.phase !== "running" ||
      this.networkOnline(run.net.id) === true
    ) {
      return;
    }
    if (restartCount === undefined) {
      // Only a container the manager reports on, without a count, means
      // the manager cannot count; "missing" and "no-runtime" may pass.
      if (state === "running" || state === "stopped") run.noRestartCount = true;
      return;
    }
    const before = run.restartCount;
    run.restartCount = restartCount;
    // A recreated container starts counting from 0 again.
    if (before === undefined || restartCount <= before) return;
    const now = performance.now();
    run.failedStarts ??= [];
    for (let i = before; i < restartCount; i++) run.failedStarts.push(now);
    this.scheduleStartExpiry(run);
    // The cause of this failure, or none: not the cause of an earlier one.
    run.startError = undefined;
    try {
      const lines = await container.getLogs({
        tail: LOG_LINES_FOR_START_ERROR,
      });
      if (signal.aborted || this.networkOnline(run.net.id) === true) return;
      const message = startErrorFromLogs(lines ?? []);
      if (message !== undefined) {
        run.startError = {
          message,
          coordinatorLink: coordinatorLinkError(message),
        };
      }
    } catch (err) {
      // The container can be recreated between the two calls.
      this.app.debug(`${run.net.id}: could not read its log: ${errMsg(err)}`);
    } finally {
      if (!signal.aborted) this.report();
    }
  }

  private async stopWatching(run: NetworkRun): Promise<void> {
    clearInterval(run.exitCheck);
    run.exitCheck = undefined;
    clearTimeout(run.startRetry);
    run.startRetry = undefined;
    clearInterval(run.startWatch);
    run.startWatch = undefined;
    clearTimeout(run.startExpiry);
    run.startExpiry = undefined;
    const done = Promise.all([run.watch?.stop(), run.stickWork]);
    run.watch = undefined;
    if (!(await settledWithin(done, STICK_WORK_STOP_MS))) {
      this.app.debug(`${run.net.id}: stopping while a container step runs`);
    }
  }

  private async restartIfExited(
    run: NetworkRun,
    signal: AbortSignal,
  ): Promise<void> {
    const { container, net } = run;
    if (signal.aborted || container === undefined || !this.manager) return;
    const online = this.networkOnline(net.id);
    if (recoveryEstablished(online)) {
      run.exitFailures = undefined;
      run.exitRetryAt = undefined;
    }
    if (!exitCheckNeeded(run.phase, online)) return;
    if (recreateDeferred("exited", Date.now(), run.exitRetryAt)) return;
    const state = await untilAborted(container.getState(), signal);
    // A running container keeps the back-off: one a stuck recreate could not
    // fix is not recovered until Zigbee2MQTT is online or a recreate works.
    if (signal.aborted || state === undefined || !containerGone(state)) return;
    // A stick the probe reports missing is the watch's to handle; one it
    // cannot tell about is tried, since the container is down either way.
    const probe = await untilAborted(
      probeHostDevice(this.manager, net.serialPort),
      signal,
    );
    if (signal.aborted || probe?.exists === false) return;
    this.app.debug(`${net.id}: Zigbee2MQTT ${state} with its stick plugged in`);
    await this.recreate(run, "Zigbee2MQTT exited; restarting", signal);
  }

  private async onStickEvent(
    run: NetworkRun,
    event: DeviceWatchEvent,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return;
    const { net } = run;
    if (event === "unplugged") {
      await this.stopWhileUnplugged(run, signal);
      return;
    }
    if (run.container === undefined) {
      await this.startUsbNetwork(net, signal);
      return;
    }
    if (recreateDeferred(event, Date.now(), run.exitRetryAt)) return;
    await this.recreate(run, "restarting Zigbee2MQTT", signal);
  }

  private async recreate(
    run: NetworkRun,
    message: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { container, net } = run;
    if (container === undefined || signal.aborted) return;
    this.setPhase(net.id, "starting", message);
    const attemptStart = Date.now();
    try {
      // A recreate, not a start: the stick may have come back as another
      // device node, which only a new container is given.
      await container.applyUpdate(
        container.lastStartedTag ?? z2mImage(net).tag,
        { signal },
      );
      if (signal.aborted) return;
      // Any recreate that works, a replug's included, ends the exit check's
      // back-off, so the next exit is again retried within one interval.
      run.exitFailures = undefined;
      run.exitRetryAt = undefined;
      this.newContainer(run);
      this.setPhase(net.id, "running");
    } catch (err) {
      if (signal.aborted) return;
      // A recreate that keeps failing (an image that cannot be pulled, say)
      // must not hit the runtime on every check or stuck report.
      const failures = (run.exitFailures ?? 0) + 1;
      run.exitFailures = failures;
      run.exitRetryAt = nextRetryAt(
        attemptStart,
        failures,
        DEVICE_WATCH_INTERVAL_MS,
      );
      this.setPhase(net.id, "error", errMsg(err));
    }
  }

  /**
   * The watch reports `unplugged` once, so a failed stop is retried here: a
   * container left running would loop on a node that is gone while the
   * network reads "waiting".
   */
  private async stopWhileUnplugged(
    run: NetworkRun,
    signal: AbortSignal,
  ): Promise<void> {
    const { net } = run;
    const name = z2mContainerName(net.id);
    // A start still in flight would bring the container back after the stop,
    // so it settles first; its own outcome is reported by startNetwork.
    await run.starting?.catch(() => undefined);
    if (signal.aborted) return;
    for (let attempt = 1; ; attempt++) {
      try {
        await this.manager?.stop(name);
        if (signal.aborted) return;
        this.setPhase(net.id, "waiting", unpluggedMessage(net.serialPort));
        return;
      } catch (err) {
        if (signal.aborted) return;
        this.app.error(`could not stop ${name}: ${errMsg(err)}`);
        if (attempt === STOP_ATTEMPTS) {
          this.setPhase(
            net.id,
            "error",
            `${net.serialPort} is unplugged, but Zigbee2MQTT could not be stopped: ${errMsg(err)}`,
          );
          return;
        }
      }
      await delay(STOP_RETRY_MS, undefined, { signal }).catch(() => undefined);
      if (signal.aborted) return;
    }
  }

  private onDiscoveryChange(): void {
    const signal = this.abort?.signal;
    if (signal === undefined || signal.aborted) return;
    this.esposChain = this.esposChain
      .then(() => this.reconcileEspos(signal))
      .catch((err: unknown) => this.app.error(errMsg(err)));
    this.report();
  }

  /**
   * Start every espOS network whose coordinator address is known, and
   * restart one whose coordinator moved to a new address.
   */
  private async reconcileEspos(signal: AbortSignal): Promise<void> {
    if (this.manager === undefined || this.mount === undefined) return;
    for (const run of this.runs.values()) {
      if (signal.aborted) return;
      if (!run.net.enabled || run.net.coordinator !== "espos") continue;
      const address = await this.discovery?.resolve(run.net.esposAddress);
      // The lookup can outlive a restart; a newer run owns the phases now.
      if (signal.aborted) return;
      if (address === undefined) {
        if (run.phase === "error" && run.triedAddress !== undefined) {
          // A hostname whose DNS lookup failed this time: no mDNS
          // announcement would bring the next try, so keep the timer going.
          if (run.startRetry === undefined) this.retryIfFailed(run, signal);
        } else if (run.serialPort === undefined) {
          this.setPhase(
            run.net.id,
            "waiting",
            `waiting for espOS coordinator "${run.net.esposAddress}" on mDNS`,
          );
        }
        continue;
      }
      if (address === run.serialPort && run.phase === "running") continue;
      // A failed network waits for its own timer; another network's timer
      // or an mDNS announcement of the same address does not cut it short.
      // A new address is tried at once.
      if (
        address === run.triedAddress &&
        run.phase === "error" &&
        run.startRetry !== undefined
      ) {
        continue;
      }
      run.triedAddress = address;
      await this.startNetwork(run.net, { serialPort: address }, signal);
      if (signal.aborted) return;
      this.retryIfFailed(run, signal);
    }
  }

  /**
   * A failed start (an image pull without internet, a manager that was not
   * ready) is tried again with growing waits, instead of leaving the
   * network in error until mDNS announces a change or the plugin restarts.
   */
  private retryIfFailed(run: NetworkRun, signal: AbortSignal): void {
    clearTimeout(run.startRetry);
    run.startRetry = undefined;
    if (run.phase !== "error") {
      run.startFailures = 0;
      return;
    }
    run.startFailures = (run.startFailures ?? 0) + 1;
    const wait = startRetryDelayMs(run.startFailures);
    const reason = (run.message ?? "start failed").replace(RETRY_NOTE, "");
    this.setPhase(
      run.net.id,
      "error",
      `${reason}; trying again in ${describeDelay(wait)}`,
    );
    const timer = setTimeout(() => {
      // Cleared first, so this timer's own reconcile is not skipped as
      // waiting for it.
      if (run.startRetry === timer) run.startRetry = undefined;
      if (signal.aborted) return;
      this.onDiscoveryChange();
    }, wait);
    timer.unref?.();
    run.startRetry = timer;
  }

  private async startNetwork(
    net: NetworkConfig,
    access: CoordinatorAccess,
    signal: AbortSignal,
  ): Promise<void> {
    const run = this.runs.get(net.id);
    if (
      run === undefined ||
      this.mount === undefined ||
      this.settings === undefined
    ) {
      return;
    }
    const settings = this.settings;
    const mount = this.mount;
    const { image, tag } = z2mImage(net);
    this.setPhase(net.id, "starting", `starting Zigbee2MQTT (${image}:${tag})`);
    try {
      const { frontendToken } = await ensureZ2mFiles(
        this.app.getDataDirPath(),
        net,
      );
      run.frontendToken = frontendToken;
      run.container ??= new ManagedContainer({
        app: this.app,
        pluginId: PLUGIN_ID,
        name: z2mContainerName(net.id),
        image,
        defaultTag: tag,
        // Read the current access on every (re)build: an espOS coordinator
        // that moved is restarted through the same container object.
        buildConfig: (t) =>
          z2mContainer(
            net,
            settings,
            image,
            t,
            mount,
            {
              serialPort: run.serialPort ?? access.serialPort,
              devices: access.devices,
              groupAdd: access.groupAdd,
            },
            frontendToken,
          ),
        quiet: true,
      });
      run.serialPort = access.serialPort;
      run.starting = run.container.start(tag, { signal });
      await run.starting;
      if (signal.aborted) return;
      this.newContainer(run);
      this.setPhase(net.id, "running");
      this.watchStarts(run, signal);
    } catch (err) {
      if (signal.aborted) return;
      this.setPhase(net.id, "error", errMsg(err));
    }
  }

  /** Start-up steps go to the debug log too: the status line needs a login. */
  private progress(message: string): void {
    this.app.setPluginStatus(message);
    this.app.debug(message);
  }

  private setPhase(id: string, phase: NetworkPhase, message?: string): void {
    const run = this.runs.get(id);
    if (run === undefined) return;
    run.phase = phase;
    run.message = message;
    this.app.debug(`${id}: ${phase}${message ? ` (${message})` : ""}`);
    this.report();
  }

  private report(): void {
    if (!this.running || this.problems.length > 0) return;
    const status = this.status();
    const errors = status.networks.filter((n) => n.phase === "error");
    const parts = status.networks
      .filter((n) => n.phase !== "disabled")
      .map((n) => {
        if (n.phase !== "running") return `${n.id}: ${n.message ?? n.phase}`;
        const state =
          n.online === undefined
            ? "Zigbee2MQTT starting"
            : n.online
              ? "online"
              : "Zigbee2MQTT offline";
        const count = n.devices.length;
        const updates = n.devices.filter(
          (d) => d.firmwareUpdate !== undefined,
        ).length;
        return (
          `${n.id}: ${state}, ${count} device${count === 1 ? "" : "s"}` +
          (updates > 0
            ? `, ${updates} firmware update${updates === 1 ? "" : "s"}`
            : "") +
          unstableNote(n)
        );
      });
    if (status.discovered.length > 0) {
      parts.push(
        `unconfigured espOS coordinator: ${status.discovered
          .map((c) => `${c.name} (${c.address})`)
          .join(", ")}`,
      );
    }
    const found = status.usbSticks.length + status.discovered.length;
    if (found > 0 && status.networks.length === 0) {
      parts.push(
        found === 1
          ? "Zigbee coordinator found; choose it in the Zigbee web app"
          : `${String(found)} Zigbee coordinators found; choose one in the Zigbee web app`,
      );
    }
    const line =
      parts.join(" · ") ||
      (status.networks.length === 0
        ? "Waiting for a Zigbee stick or espOS gateway"
        : "Broker running");
    if (errors.length > 0) {
      this.app.setPluginError(line);
    } else {
      this.app.setPluginStatus(
        status.brokerConnected || status.networks.length === 0
          ? line
          : `${line} · MQTT not connected`,
      );
    }
  }
}

/** A refused `useCoordinator`, with the HTTP status that says why. */
export class UseCoordinatorError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}
