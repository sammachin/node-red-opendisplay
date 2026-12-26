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
| **button** | Sends a message when a button on the display is pressed or its NFC tag is tapped (Bluetooth only). |
| **led** | Flashes the display's LED in a colour or pattern. |

Typical flow: `inject → render → send`. See the examples in `examples/`.

## Charts and gauges

The render node has chart helpers that turn values from `msg` into SVG, so a template needs no function node
to do the maths. Each is a Mustache section whose body is JSON options; `{{...}}` inside it is filled from `msg`
(and escaped for JSON), and a string starting with `@` reads a value (such as an array) from `msg`:

```html
{{#chart.gauge}}{"value": {{payload.temperature}}, "min": 0, "max": 40, "unit": "°"}{{/chart.gauge}}
{{#chart.sparkline}}{"values": "@payload.history", "width": 270, "height": 140}{{/chart.sparkline}}
```

![Dashboard using every helper](docs/dashboard-example.png)

| Helper | Options (defaults) |
|---|---|
| `chart.gauge` | `value`, `min` (0), `max` (100), `width` (300), `thickness`, `sweep` (240°, 90–300), `color` (red) or `zones`, `track` (white), `label`, `unit`, `decimals`, `fontSize`, `showMinMax` (true) |
| `chart.ring` | `value`, `min`, `max`, `size` (200), `thickness`, `color` (blue) or `zones`, `track`, `label`, `unit`, `decimals`, `fontSize` |
| `chart.progress` | `value`, `min`, `max`, `width` (300), `height` (24), `color` (black) or `zones`, `label` (false; `true` shows the value), `unit`, `fontSize` |
| `chart.bars` | `values`, `labels`, `width` (400), `height` (200), `color` (blue), `colors` (per bar), `highlightAbove` + `highlightColor` (red), `min` (0), `max`, `showValues` (true), `decimals`, `fontSize` (16), `gap` |
| `chart.sparkline` | `values`, `width` (400), `height` (120), `color` (black), `strokeWidth` (3), `fill`, `dot` (true), `dotColor` (red), `min`, `max`, `showMinMax` (false), `decimals`, `fontSize` |

`zones` colours a value by range: `[{"upTo": 16, "color": "#0000ff"}, {"upTo": 25, "color": "#00ff00"}, {"color": "#ff0000"}]`.
Sizes are pixels. Stick to the panel's inks: light greys turn white on most panels.

Examples to import (Menu → Import → Examples, or the files in `examples/`):
- `temperature-display.json`: a simple text template.
- `charts-dashboard.json`: the dashboard above, with a function node making sample data. Sized for 600x448.

## Emoji and images

Unicode emoji work in templates and in `msg` values (`☀️ {{payload.icon}}`), with no network needed. The satori
engine draws them with [Twemoji](https://github.com/jdecked/twemoji) (artwork CC-BY 4.0); Chromium uses the system's emoji font.
Turn dithering on in the render node if you use them: without it, pale parts such as clouds turn white.
Emoji inside SVG chart labels (`gauge`, `ring`, `bars`, `sparkline`) are not supported; put them in the HTML beside the chart.

`<img>` takes a public URL, or a PNG, JPEG or SVG data URI. Give it a size, and use triple braces so the URL is not escaped:
`<img src="{{{payload.image}}}" style="width:200px; height:150px"/>`. The satori engine refuses URLs on private networks and does not
draw WebP; fetch LAN images with an http request node (output: a binary buffer) and convert them with
`"data:image/jpeg;base64," + msg.payload.toString("base64")`.

## Buttons and LED

Tags with buttons, NFC or an LED, such as the Solum M3 (nRF52811) range, can be used as inputs and signals. Press
**Read settings from display** in the display settings to see what yours has. Import `examples/buttons-led.json` to try both.

The **button** node outputs `{ "button": 1, "event": "press", "count": 1 }`. `event` is `press`, `release`, or `tap` with
button `"nfc"`. The display announces these in its Bluetooth advertisements, so Node-RED scans all the time and must be in range;
an odd press can be lost. Listening pauses
while Node-RED is connected to any Bluetooth display. A press made meanwhile is reported afterwards if the tag counted it,
but several presses may come through as one.

The **led** node takes a colour (`"green"`, `"#00ff00"`), `"off"`, or an object, with the node's settings as defaults:

```json
{ "colors": ["red", "blue"], "flashes": 5, "gap": 200, "brightness": 16 }
```

There is no permanent "on": nRF52811 tags stop any pattern after 10 seconds and ignore everything else until it ends.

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

Uses [`@stoprocent/noble`](https://github.com/stoprocent/noble), which comes ready built for Raspberry Pi. On Linux/Raspberry Pi give Node a capability so it
does not need root:

```bash
sudo setcap cap_net_raw+eip $(eval readlink -f $(which node))
```

Bluetooth runs in its own process, started when first needed, because the library can block while it
connects. It listens for buttons whenever it has nothing to send and does one thing at a time: LED messages go before
waiting images, and a newer LED message or image replaces one still waiting for the same display. If it crashes or
hangs, the message being sent fails with an error and the process is restarted.

On macOS, allow Bluetooth for the app that runs Node-RED (Terminal, etc.) when prompted.

Uploads use direct write (`0x0070`/`0x0071`/`0x0072`), with zlib compression when the display advertises it.
Not yet supported: displays that are claimed or need an encryption key, partial updates, and PIPE (windowed) writes.

