# @sammachin/node-red-opendisplay

Node-RED nodes that render an HTML + Mustache template to an image and send it to an
[OpenDisplay](https://opendisplay.org) e-paper display over BLE or WiFI

![Example on a 6-colour panel](docs/example-spectra6.png)

## Nodes

| Node | What it does |
|---|---|
| **opendisplay-device** (config) | A display, found by its `OD…` name, MAC address (Linux) or BLE id (macOS). **Scan** and **Read settings from display** fill in the resolution, colours and rotation, which are saved with the flow. |
| **render** | Fills an HTML template with values from `msg` (`{{payload.temp}}`), renders it at the display's size, reduces it to the panel's colours and packs the frame. Outputs a PNG preview in `msg.payload` and the frame in `msg.opendisplay`. Has a **Preview** button in the editor. |
| **send** | Uploads `msg.opendisplay` (or any PNG in `msg.payload`) and waits for the refresh to finish. |

Typical flow: `inject → render → send`. See `examples/temperature-display.json`.

## Renderers

- **Satori** (default): pure JS/WASM, fast (~150 ms for 800x480) and runs anywhere. Supports a subset of CSS:
  flexbox layout, every element with more than one child needs `display:flex`, no grid or floats.
  Inter 400/700 is built in. Use `flex:1` rather than `width:100%` plus padding to fill the screen.
- **Chromium**: full HTML/CSS via headless Chromium. Install puppeteer in your Node-RED user directory:
  `cd ~/.node-red && npm install puppeteer` (or set the path to a system Chromium in the node).

## Colours

Templates are drawn in the orientation you look at the display (the configured rotation is applied for you)
on a white background. Use the panel's pure inks for crisp output: `#000000 #ffffff #ff0000 #ffff00 #0000ff #00ff00`.
Other colours go to the nearest ink, or are dithered (Floyd–Steinberg, Atkinson, Stucki). For photos on Spectra 6
the **Measured ink** palette matches against what the inks really look like.

Supported colour schemes: black/white, BWR, BWY, BWRY, 6-colour (Spectra 6, incl. split controllers),
4- and 16-level grey, 7-colour. The DisplayConfig frame layout (split, mirror, fold, column-major, ...) is honoured.

## WiFi

Displays whose firmware runs the LAN server (TCP port 2446) can be reached over WiFi: choose **WiFi / LAN** in the
display settings and press **Scan network** (mDNS `_opendisplay._tcp`) or enter the IP address/hostname.
Uploads use ~4 KB chunks instead of 230 bytes, so they are much faster than BLE. Plain TCP only; TLS is not supported yet.
On macOS, allow **Local Network** access for the app that runs Node-RED.

## Bluetooth

Uses [`@abandonware/noble`](https://github.com/abandonware/noble). On Linux/Raspberry Pi give Node a capability so it
does not need root:

```bash
sudo setcap cap_net_raw+eip $(eval readlink -f $(which node))
```

On macOS, allow Bluetooth for the app that runs Node-RED (Terminal, etc.) when prompted.

Uploads use direct write (`0x0070`/`0x0071`/`0x0072`), with zlib compression when the display advertises it.
Not yet supported: displays that are claimed or need an encryption key, partial updates, and PIPE (windowed) writes.

