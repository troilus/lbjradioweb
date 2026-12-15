# BF_Writer_CD22 K-head BLE adapter — UART baud rate (AE10)

Measured 2026-12-14/15 on Windows with Python bleak and Web Bluetooth.
Hardware: `BF_Writer_CD22 ` (trailing space), UV-K1 (LBJRADIO v5.6.19),
UV-5R (protocol 2), UV-K5 V1 (k5lbj v1.1.2).

## Summary

- The adapter is a transparent BLE-to-UART bridge for the radio's K-head
  programming port. The radio side runs **38400 8N1** (the K1's stock K-head
  rate).
- Data path: **`0xFF02` (write without response) host -> radio**, **`0xFF01`
  (indicate) radio -> host**.
- After connecting, **write the module UART baud rate to `0xAE10`**:
  `00 96 00 00` (38400, little-endian uint32, Hz). The factory value is
  `00 00 00 00`, which is **not** 38400; until `0xAE10` is written the
  adapter forwards no bytes at all and every handshake gets 0 bytes back.
- **`0xAE10` is not retained across power-off.** It is volatile: after the
  adapter loses power it is back to `00 00 00 00`, so the host must write it
  again on every power-up / connection. Do not rely on a previous session.
- The radio's K-head UART is fixed at 38400 (the rate menu was removed), so
  the radio needs no menu or firmware change; stock v5.6.19 works as is.
- `0xAE01/0xAE02` are a BLE-level loopback, not a data path. Do not use them.

## GATT layout

| Item | Value |
|---|---|
| Advertised name | `BF_Writer_CD22 ` (trailing space) |
| Transport | BLE GATT (no classic SPP) |
| Advertised service | `0xBF98` (not in the GATT table; do not use) |
| Radio side | K-head 2-pin programming port, 38400 8N1 |

Service `0xFF00` (short UUIDs expand to `0000xxxx-0000-1000-8000-00805f9b34fb`):

| Characteristic | Properties | Purpose | Notes |
|---|---|---|---|
| `0xFF02` | write without response | host -> radio | only data write port |
| `0xFF01` | indicate | radio -> host | only data receive port |
| `0xAE10` | read / write | module UART baud rate | u32 little-endian Hz, volatile |
| `0xAE01` | write without response | loopback write | echoes to `AE02`, never reaches the radio |
| `0xAE02` | notify | loopback notify | same |
| `0xAE04` | notify | unused | silent |

Service `0xAE3A` (`0xAE3B` wNR / `0xAE3C` notify) is unused.

## `0xAE10` — module UART baud rate

- 4 bytes, little-endian `uint32`, unit **Hz**.
- Examples: `80 25 00 00` = 9600, `00 96 00 00` = 38400, `00 C2 01 00` = 115200.
- `00 00 00 00` = unconfigured (factory / after power-off). Not 38400.
- The register does not validate: 1200 ... 3,000,000 all read back exactly as
  written. A read-back match therefore does **not** prove the module UART
  actually runs at that rate; only an end-to-end exchange does.
- End-to-end verified rates: **9600** and **38400**.
- The vendor app (Ola Radio, `com.aewt.app.friends`) writes `AE10` on every
  connection ("写入波特率数据"); its model table only uses 9600 and 115200.

## End-to-end check on K1 at 38400

```
AE10 write 00 96 00 00 (38400), read back 00 96 00 00
FF02 <- 0x0514 frame (encrypted)
FF01 -> 0x0515, len 36, "BD8CKF v5.6.20"   (~60 ms)
```

## Host checklist

1. Connect, get service `0xFF00`, characteristic `0xAE10`.
2. Write the 4-byte little-endian rate on **every** connection / power-up
   (38400 = `00 96 00 00`) and read it back to confirm. Reading first and
   skipping the write only when the value already matches is fine, but do not
   assume a previous session's value survived.
3. Subscribe to `0xFF01`, send frames to `0xFF02`.
4. Poll `0x0740`, wait up to 150 ms for `0x0741`, pad the cycle to 200 ms
   (a 152-byte reply takes ~40 ms at 38400).
