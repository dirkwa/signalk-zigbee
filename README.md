# signalk-zigbee

Zigbee sensors, switches and plugs in Signal K, through
[Zigbee2MQTT](https://www.zigbee2mqtt.io).

The plugin runs Mosquitto and Zigbee2MQTT as managed containers via
[signalk-container](https://github.com/dirkwa/signalk-container). Every
device you pair is mapped to Signal K paths automatically, from
Zigbee2MQTT's own device definitions: values arrive in SI units with
metadata, and writable device settings accept Signal K PUT requests. There
is no per-device configuration to write.

## Coordinators

A coordinator is the radio that forms a Zigbee network. Two kinds are
supported:

- **A USB stick on the Signal K host**, e.g. Sonoff ZBDongle-E/-P, Home
  Assistant SkyConnect/ZBT-1, or a compatible clone.
- **An espOS Zigbee gateway on the boat's network**: a small ESP32-C5 or
  ESP32-C6 board running the
  [espos-zigbee-coordinator](https://github.com/dirkwa/espos-zigbee-coordinator)
  firmware. It puts the Zigbee radio on the boat's Wi-Fi, so it can sit where
  the sensors are instead of in a USB port on the Signal K server. Flash it
  from the [hosted flasher](https://signalk-espos.github.io/signalk-espos-manager/flash/)
  in Chrome or Edge, or from the Flash page of
  [signalk-espos-manager](https://github.com/signalk-espOS/signalk-espos-manager).
  Zigbee2MQTT reaches it at `tcp://<ip>:6638` with the `zboss` adapter; the
  plugin finds it by itself.

Zigbee2MQTT drives exactly one coordinator, so the plugin starts one
Zigbee2MQTT container per coordinator. Each coordinator forms its own Zigbee
network; a device is paired to one of them. Networks are not merged.

## Requirements

- Signal K server with [signalk-container](https://www.npmjs.com/package/signalk-container) 1.37 or later
  and rootless Podman or Docker.
- Signal K running on the host network: bare metal, or the
  [universal installer](https://github.com/dirkwa/signalk-universal-installer)
  container. Mosquitto and Zigbee2MQTT use host networking and are reached on
  `127.0.0.1`.
- A USB coordinator can be plugged in while Signal K runs, also in a
  containerized Signal K: signalk-container passes the stick from the host
  to Zigbee2MQTT. The plugin notices a stick plugged in or pulled out within
  a minute or two: it stops Zigbee2MQTT while the stick is out and starts it
  again when it is back, with no plugin restart (in a containerized Signal K,
  noticing a pulled stick needs signalk-container 1.37.3). This works for
  `/dev/serial/by-id/…`, `/dev/serial/by-path/…`, `/dev/ttyUSB*` and
  `/dev/ttyACM*`; any other name must first be passed to the Signal K
  container (universal installer: `signalk hardware rescan`).

## Configuration

**Choosing the coordinator is one click.** The plugin is enabled when it is
installed, so after the server restart it is already running (disable it
under Plugin Config if you don't want it). Until a network exists it starts
no container, so port 1883 stays free for a broker the boat already runs.

While no network is configured, the plugin looks for coordinators: Zigbee
sticks among the host's `/dev/serial/by-id` devices, about once a minute, and
espOS Zigbee gateways on the network through mDNS. The **Zigbee** web app
lists what it found, each with a **Use this stick** or **Use this gateway**
button for an admin. One click saves it as the network `main`, with the
matching adapter driver for a stick, and starts Mosquitto and Zigbee2MQTT.
The plugin never does this on its own: Zigbee2MQTT forms a new Zigbee network
on the coordinator, which ends a network another program (Home Assistant, for
one) kept on it.

Recognised sticks are, among others, the Sonoff ZBDongle-P, -E and Dongle
Max/Plus/Lite, ConBee II and III, Home Assistant SkyConnect and Connect
ZBT-1/ZBT-2, SMLIGHT SLZB-06/07, ZiGate and TI CC2531/CC2652. A containerized
Signal K needs signalk-container 1.37.2 or later to list them.

An original ConBee (before ConBee II) may show up only under a generic FTDI
name such as `usb-FTDI_FT230X_Basic_UART_…`, which other serial adapters
share, so it is not offered. Add it by hand with adapter driver
`deconz` and baud rate 38400.

Otherwise: Server → Plugin Config → Zigbee (Zigbee2MQTT). Add one entry under
**Zigbee networks** per coordinator:

| Field              | USB                                     | espOS                                         |
| ------------------ | --------------------------------------- | --------------------------------------------- |
| Network id         | short name, e.g. `main`                 | e.g. `flybridge`                              |
| Coordinator        | USB stick on this host                  | espOS device on the network                   |
| Serial port        | `/dev/serial/by-id/…` (survives replug) | —                                             |
| Adapter driver     | `ember` (EFR32), `zstack` (CC26xx), …   | always `zboss`                                |
| espOS coordinator  | —                                       | IPv4 address, hostname, mDNS name or espOS id |
| Zigbee2MQTT image  | empty: official image                   | empty: `ghcr.io/tostmann/zigbee2mqtt-esp32`   |
| Web interface port | 8099, 8100, … per network               | same                                          |
| Zigbee channel     | only used when the network is formed    | same                                          |

The default image for espOS coordinators is the patched
`ghcr.io/tostmann/zigbee2mqtt-esp32`: it has longer timeouts for the TCP link
and supports coordinator backup and restore. It is published only as
`latest` and `sha-*` tags, so the plugin pins one `sha-*` build and moves to
a newer one with a plugin release, as it does for the official image. The
official `ghcr.io/koenkk/zigbee2mqtt` image also works with espOS
coordinators and can be chosen per network.

An espOS coordinator accepts a single TCP connection, which Zigbee2MQTT
holds. The plugin therefore never connects to it itself: it finds the
coordinator through mDNS (service `_espos-zigbee._tcp`) and restarts
that network's Zigbee2MQTT when the coordinator announces a new address.
Coordinators seen on mDNS that no network uses yet are listed in the plugin
status and in the web app. When Zigbee2MQTT for an espOS network fails to
start, for example because its image cannot be pulled without internet, the
plugin tries again after 30 s and then at growing intervals, up to every 15
minutes, and says when in the status.

Set up each espOS coordinator on one Signal K server only. Every server on
the LAN sees it on mDNS, and the coordinator lets a newly connecting client
take over from the connected one. Two Zigbee2MQTT instances on the same
coordinator therefore throw each other off every minute or so, and neither
can pair devices. The web app says so when Zigbee2MQTT keeps losing its
coordinator.

### Existing broker and Zigbee2MQTT

Where Mosquitto and Zigbee2MQTT already run elsewhere, or the host has no
container runtime, switch off **Run Mosquitto and Zigbee2MQTT** and set
**MQTT broker URL** (e.g. `mqtt://192.168.1.10:1883`, credentials as
`mqtt://user:password@host:1883`). The plugin then starts no containers and
reads each enabled network from the MQTT base topic `zigbee2mqtt-<network id>`,
so set Zigbee2MQTT's `mqtt.base_topic` to match. Only the network id matters
then; coordinator, image and port settings are not used, and the espOS
address is shown in the web app as given.

### Web interface access

Host networking puts each Zigbee2MQTT web interface on the LAN, where it
would give anyone full control of that Zigbee network. The plugin therefore
generates an access token per network, kept in
`plugin-config-data/signalk-zigbee/networks/<id>/frontend-token`. The links
in the Zigbee web app carry the token when you are logged in to Signal K as
an admin; anyone else is asked for it by Zigbee2MQTT.

### Pairing

Open the **Zigbee** web app, press **Allow pairing** on a network, then put
the device into pairing mode (on most Sonoff sensors: hold the button for
five seconds). A new device is named after its IEEE address; admins can
**Rename** it right in the device list. The full Zigbee2MQTT interface is
linked from the same page, for OTA updates and the network map.

When Zigbee2MQTT has a firmware update for a device, the device list marks
it, with the release notes as a tooltip and, for a Zigbee2MQTT the plugin
runs, a link to Zigbee2MQTT's OTA page, and the plugin status counts it (`main: online, 2 devices, 1
firmware update`). Installing stays with Zigbee2MQTT. Zigbee2MQTT learns
of an update when the device asks for one, so it can take hours to show.

Pairing needs Zigbee2MQTT online. While it is offline, **Allow pairing**
answers at once, with the error Zigbee2MQTT logged right before going
offline if there was one. When Zigbee2MQTT restarted or lost its
coordinator twice or more in the last ten minutes, the network says so.
When the plugin runs Zigbee2MQTT and it keeps failing during start-up, so
it never gets online, the plugin counts the restarts of its container and
shows the cause from the container log, for example a coordinator that
does not answer. **Allow pairing** and **Rename** add that cause to their
answer.

## Signal K paths

By default a device lands under `zigbee.<network>.<name>`, where `<name>` is
its Zigbee2MQTT friendly name in camelCase (`TEMP internal` becomes
`tempInternal`). Rename the device (in the Zigbee
web app or in Zigbee2MQTT) and the paths follow; values under the old path
are emptied. The template is configurable (`{network}`, `{name}`,
`{ieee}`), and **Per-device paths** gives a single device a meaningful place
by its IEEE address, e.g. `environment.inside.saloon`.

Each property becomes one leaf, named after the Zigbee2MQTT property in
camelCase; `humidity` becomes `relativeHumidity` and `linkquality`
`linkQuality`. A SONOFF SNZB-02D with base path `environment.inside.saloon`:

| Path                                                  | Units | PUT |
| ----------------------------------------------------- | ----- | --- |
| `environment.inside.saloon.temperature`               | K     |     |
| `environment.inside.saloon.relativeHumidity`          | ratio |     |
| `environment.inside.saloon.battery`                   | ratio |     |
| `environment.inside.saloon.linkQuality`               | ratio |     |
| `environment.inside.saloon.comfortTemperatureMin/Max` | K     | yes |
| `environment.inside.saloon.comfortHumidityMin/Max`    | ratio | yes |
| `environment.inside.saloon.temperatureUnits`          |       | yes |
| `environment.inside.saloon.temperatureCalibration`    | K     | yes |
| `environment.inside.saloon.humidityCalibration`       | ratio | yes |

Units are converted to SI: °C → K, % → ratio, hPa → Pa, mV → V, kWh → J and
so on. Calibration and offset values are treated as differences (+1 °C is
+1 K). Link quality (LQI, 0 to 255) becomes a ratio of the best link. The
Data Browser of Signal K 2.19 and later draws it as a bar that is green from
about LQI 100, yellow from about 50 and red below; older servers show the
ratio as a number. Units without an SI counterpart (lx, ppm) pass
through unchanged and are named in the path metadata. On/off values become
`true`/`false`. A property with a fixed set of named values lists them in
the path metadata (`meta.enum`), so a client can offer a choice instead of free
text: the siren's `alarmSoundType`, for example, lists `siren_classic`,
`tone_chirp` and the rest. A path that stops having such a list gets
`enum: null`, which clears the old one, also after a plugin restart: the
paths given a list are kept in `enum-paths.json` in the plugin's data
directory.
Composite and list properties (a light's `color` with its `x`/`y`, a
schedule, the OTA `update` block) are not mapped to paths; use the
Zigbee2MQTT interface for those.

A PUT is converted back to Zigbee2MQTT's units and sent as a `/set` request.
A command that Zigbee2MQTT can only set gets a path as well, as the target
for a PUT: a SONOFF SNZB-09P siren starts sounding with a PUT of `true` to
`…sirenOn` and stops with `false`, and a Philips Hue motion sensor blinks
its LED with a PUT of `identify` to `…identify`. Such a path has a value
only if Zigbee2MQTT reports one, as it does for the siren. Settings such as
the siren's `alarmLightEnable` choose how it alarms; they do not start it.
Many other sirens sound through the `warning` composite, which is not
mapped. A set-only command with reset, restart, reboot, clear or
calibrate (calibration …) as a word of its name (`factory_reset`,
`restart_device`, `reset_energy_meters` …) gets no path; use the
Zigbee2MQTT interface for those. This goes by the name only.
Battery-powered sensors only listen right after they wake up: press the
device's button before changing one of its settings or sending it a command.

## How it runs

| Container             | Image               | Purpose                            |
| --------------------- | ------------------- | ---------------------------------- |
| `sk-zigbee-mosquitto` | `eclipse-mosquitto` | MQTT broker on `127.0.0.1:1883`    |
| `sk-zigbee2mqtt-<id>` | per network         | one Zigbee network per coordinator |

Data lives in the plugin's data directory
(`plugin-config-data/signalk-zigbee/`): the broker's persistence and one
directory per network with Zigbee2MQTT's `configuration.yaml`, database and
coordinator backup, plus `enum-paths.json`, the paths given a value list.
Back this directory up; it holds the network keys.

The plugin writes `configuration.yaml` only when a network is new. Everything
it controls (broker, coordinator, adapter, base topic, web port) is passed to
Zigbee2MQTT as environment overrides, so changes you make in the
Zigbee2MQTT interface are kept. Each network publishes under the MQTT base
topic `zigbee2mqtt-<id>`.

The plugin switches on three Zigbee2MQTT options through its options API,
and writes them into the `configuration.yaml` of a new network:

- `device_options.retain`, so the broker keeps each device's last state. A
  sensor may report only once an hour; after a Signal K restart its paths
  are filled again right away;
- `advanced.last_seen` (ISO 8601), the time of the device's last message,
  which stamps those values with when they were reported rather than the
  restart;
- `availability`, so Zigbee2MQTT notices a device that went quiet (below).
  It starts with Zigbee2MQTT's next run. On an existing network the plugin
  therefore restarts Zigbee2MQTT once after switching it on, unless
  Zigbee2MQTT runs elsewhere (**Run Mosquitto and Zigbee2MQTT** off); then
  it starts with that Zigbee2MQTT's next restart.

Switched off in the Zigbee2MQTT interface, these options are switched on
again at the next plugin start, availability with another restart.

Zigbee devices report on change, not on a schedule, so every path carries
`meta.updateContract: "event"`. Signal K's staleness check then leaves a
quiet value alone instead of emptying it after its default timeout. Signal K
2.31 to 2.37 read that contract only from metadata the server stores, so
every path also carries `meta.timeout: 0`, which those releases read from
the plugin too and which means the same: never stale. To have a path timed
out anyway, set both its update contract to `periodic` and a timeout for it
in the Data Browser; what you set there takes precedence. Timeouts apply only
while **Enforce Data Timeouts** is on (Server → Settings), which is off by
default in Signal K 2.38. Metadata belongs to
a path, not to a source, so give a device a base path of its own: on a path
that another source publishes to as well, these settings would keep that
source's values from timing out too.
Values are emptied instead when:

- Zigbee2MQTT marks the device offline: a battery device after 25 hours
  without a message, a mains-powered one when Zigbee2MQTT's ping after 10
  minutes of silence goes unanswered (defaults, both set in the Zigbee2MQTT
  interface). When it is back, its paths fill with the last state it sent
  while offline, or else with its next report;
- no device serves the path any more: after a rename, or when a device is
  removed or disabled;
- the plugin stops, for example to apply new settings. Its next start fills
  the paths again right away from the retained states; a device whose state
  is not retained (`retain: false` in its own options) fills them with its
  next report.

While Zigbee2MQTT itself is down, the paths keep their last values, with
the time each was reported.

Disabling the plugin stops the containers; re-enabling starts them again
without a pull. Removing or disabling a network stops its container.

## Development

```bash
npm install
npm test          # typecheck + vitest
npm run build     # tsc → dist/
npm run format    # prettier + eslint --fix
npm run ci-lint   # what CI runs
```

release-please cuts releases; never bump `package.json`'s version by hand.
Squash-merge pull requests with a Conventional Commit title: `feat` gives a
minor release, `fix`, `perf` or `revert` a patch, and `!` or a
`BREAKING CHANGE:` footer a major one. release-please keeps a
`chore: release x.y.z` pull request open; merging it tags the release,
creates the GitHub Release and publishes to npm through trusted publishing,
all in `.github/workflows/publish.yml`. The release notes are generated from
the merged pull requests, grouped by the labels `label-by-title.yml` sets
from their titles.

## License

Apache-2.0
