# signalk-zigbee

Zigbee sensors, switches and plugs in Signal K.

Pair a temperature sensor, a leak sensor or a smart plug, and its values
show up in Signal K by themselves, in SI units. Switches and settings can be
changed from any Signal K app. There is nothing to configure per device.

Under the hood the plugin runs [Zigbee2MQTT](https://www.zigbee2mqtt.io)
and an MQTT broker for you, as containers.

![The Zigbee web app](https://raw.githubusercontent.com/dirkwa/signalk-zigbee/main/public/screenshots/1_signalk-zigbee.png)

## What you need

- A Signal K server with
  [signalk-container](https://www.npmjs.com/package/signalk-container) 1.37.3
  or later, and Podman or Docker.
- A Zigbee coordinator: the radio that runs your Zigbee network. Pick one of
  the two below.

## USB stick or espOS coordinator?

|                  | USB stick                                     | espOS coordinator                                    |
| ---------------- | --------------------------------------------- | ---------------------------------------------------- |
| What it is       | Zigbee stick in the Signal K computer         | small ESP32-C5 or ESP32-C6 board on the boat's Wi-Fi |
| Where it sits    | next to the Signal K server                   | anywhere with power and Wi-Fi, close to the sensors  |
| Examples         | Sonoff ZBDongle-E/-P, SkyConnect, ConBee, ... | Waveshare ESP32-C5-WIFI6-KIT                         |
| Firmware updates | by hand, with the stick maker's tool          | over the air, from the espOS Manager in Signal K     |
| Good for         | a small boat, sensors near the server         | a server deep in a locker, a steel hull, a flybridge |

**Take a USB stick** when the Signal K computer is near your sensors. It is
the quickest start: plug it in and you are done.

**Take an espOS coordinator** when the server sits where Zigbee can't reach,
or you want the radio somewhere else on board. It runs the
[espos-zigbee-coordinator](https://github.com/dirkwa/espos-zigbee-coordinator)
firmware:

1. Flash the board once over USB from the
   [web flasher](https://signalk-espos.github.io/signalk-espos-manager/flash/)
   in Chrome or Edge.
2. Join the `espOS-xxxx` Wi-Fi it opens and enter your boat's Wi-Fi.
3. From then on it updates **over the air**, through
   [signalk-espos-manager](https://github.com/signalk-espOS/signalk-espos-manager).
   Your Zigbee network and paired devices survive every update.

You can also use both, or several of each. Every coordinator is its own
Zigbee network.

## Getting started

1. Install **signalk-zigbee** from the Signal K App Store and restart the
   server. The plugin starts by itself.
2. Plug in the stick, or power up the espOS coordinator.
3. Open the **Zigbee** web app. It lists the coordinators it found. Press
   **Use this stick** or **Use this gateway**.
4. Press **Allow pairing**, then put the device into pairing mode (on most
   Sonoff sensors, hold the button for five seconds).

The device appears in the list. Its values are under
`zigbee.<network>.<device name>` in the Data Browser. Rename it in the web app
to change the path, or give it a fixed path such as
`environment.inside.saloon` under **Per-device paths** in the plugin
settings.

Using a coordinator forms a new Zigbee network on it. If the stick already
ran a network for Home Assistant or similar, that network is gone. This is
why the plugin waits for your click.

## Good to know

- Battery sensors only listen right after they wake up. Press the device's
  button before you change one of its settings.
- A value that stops coming in is cleared when Zigbee2MQTT marks the device
  offline (a battery device after 25 hours without a message).
- Set up each espOS coordinator on one Signal K server only. Two servers on
  the same coordinator keep throwing each other off.
- Back up `plugin-config-data/signalk-zigbee/`. It holds your network keys.
- Firmware updates for Zigbee devices are shown in the device list and
  installed from the Zigbee2MQTT interface linked there.

Already running Mosquitto and Zigbee2MQTT elsewhere? Every setting, the path
rules and how the plugin runs are in the [reference](https://github.com/dirkwa/signalk-zigbee/blob/main/docs/reference.md).

## License

Apache-2.0. Contributing: [CONTRIBUTING.md](https://github.com/dirkwa/signalk-zigbee/blob/main/CONTRIBUTING.md).
