# APRS BLE TNC (local English page)

A local, single-page APRS client for the UV-K1 **KISSTNCBLE** overlay app and
the **BF_Writer CD22** K-head BLE adapter. Open `index.html` in Chrome or Edge;
nothing is uploaded and there is no server component.

## Requirements

- Radio: UV-K1 with `KISSTNCBLE.app` installed from UV Studio (stock firmware
  works; no firmware reflash). Put the VFO on an APRS frequency in FM
  (144.800 MHz in Region 1).
- Adapter: BF_Writer CD22 (or compatible K-head BLE bridge, service `0xFF00`).
- Browser: Chrome or Edge (Web Bluetooth). Desktop can open `index.html`
  directly (`file://`). On Android, if `file://` refuses Web Bluetooth, serve
  this folder over local HTTP (for example `python -m http.server`) and open
  `http://127.0.0.1:8000/`; HTTPS also works.

## Use

1. Click **Connect BLE** and choose the adapter (`BF_Writer_CD22`). The page
   writes `0xAE10 = 38400` (`00 96 00 00`) on every connection; the register is
   volatile (factory `00 00 00 00` forwards nothing).
2. Launch **KISSTNCBLE** on the radio. Key 2 on the radio sends a test frame
   (no RF) that should appear in **Packets**.
3. Set your callsign/SSID and destination/path in **Station**. The settings are
   saved in `localStorage`.
4. **Position beacon**: enter latitude/longitude (or **Use my location**) and
   a comment, then **Send position** (transmits on the air!).
5. **Message**: addressee and text, then **Send message**.
6. **Status**: text, then **Send status**.
7. Click a packet row to see the decoded fields and the raw AX.25 bytes; a
   position opens in OpenStreetMap in a new tab.

## Notes and limits

- KISS data frames are AX.25 UI frames without FCS; the radio's KISS TNC adds
  and checks the FCS.
- Received packets are kept in memory only (max 300); the page never stores
  them or sends them anywhere.
- KISS carries no RSSI; the radio screen shows the last heard station's RSSI.
- The radio TNC handles one frame from the host at a time and is half duplex.
- Supported APRS info: uncompressed and compressed positions, status,
  messages, objects, weather, telemetry; other types show the raw info field.
- The adapter's UART must be at 38400 (the page writes it on connect).

## Tests

    node --test js/*.test.js

Covers KISS framing/escaping, AX.25 address and UI frame codec, APRS
encode/decode, and the Web Bluetooth transport (AE10 write, 20-byte chunks,
loopback avoidance, disconnect handling) against a fake GATT device.
