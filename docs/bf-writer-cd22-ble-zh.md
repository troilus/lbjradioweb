# BF_Writer_CD22 K 头 BLE 适配器 技术说明

实测：2026-12-14/15，Windows + Python bleak / Web Bluetooth。硬件：`BF_Writer_CD22 `，UV-K1（LBJRADIO v5.6.19）、UV-5R（protocol2）、UV-K5 V1（k5lbj v1.1.2）。

## 1. 核心结论

- BLE ↔ K 头串口**透明桥**，电台侧串口 **38400 8N1**（K1 原厂 K 头默认速率）。
- 数据口：**`0xFF02`（write without response）主机 → 电台**，**`0xFF01`（indicate）电台 → 主机**。
- 连接后**必须先往 `0xAE10` 写模块串口波特率**：`00 96 00 00`（38400，u32 小端 Hz）。出厂是 `00 00 00 00`，**不是 38400**；不写这一下模块一个字节都不转发，任何握手都是 0 回包。
- `0xAE10` 掉电丢失（易失）：上电后回到 `00 00 00 00`，每次连接都要写；读出来已经是 38400 时可跳过写入。
- 电台 K 头串口固定 38400（固件已删除速率菜单），见 §4。
- `0xAE01/0xAE02` 是 BLE 层回环，不是数据口，别用。

## 2. 设备与 GATT

| 项 | 值 |
|---|---|
| 广播名 | `BF_Writer_CD22 `（末尾有空格） |
| 传输 | BLE GATT（无经典 SPP） |
| 广播服务 | `0xBF98`（不在 GATT 里，别用） |
| 电台侧 | K 头 2 针写频口，38400 8N1 |

服务 `0xFF00`（短 UUID 展开：`0000xxxx-0000-1000-8000-00805f9b34fb`）：

| 特征 | 属性 | 用途 | 说明 |
|---|---|---|---|
| `0xFF02` | write without response | 主机 → 电台 | 唯一数据写口 |
| `0xFF01` | indicate | 电台 → 主机 | 唯一数据收口 |
| `0xAE10` | read / write | 模块串口波特率 | u32 小端 Hz，掉电丢失（每次连接写） |
| `0xAE01` | write without response | 回环写 | 写什么 `AE02` 原样回什么，不落到电台 |
| `0xAE02` | notify | 回环通知 | 同上 |
| `0xAE04` | notify | 未用 | 静默 |

服务 `0xAE3A`：`0xAE3B`(wNR) / `0xAE3C`(notify) 未使用。

## 3. `0xAE10`：模块串口波特率

| 速率 | 写入 / 读回 |
|---|---|
| 出厂默认 | `00 00 00 00`（不转发） |
| 38400（默认） | `00 96 00 00` |
| 9600（可选） | `80 25 00 00` |
| 115200 | `00 C2 01 00` |

- 写用 write with response；写完读回校验。
- 写错速率（比如 115200 配 38400 电台）→ 立刻全静默；改回 `00 96 00 00` 立刻恢复。
- 38400 / 9600 / 115200 已测。

## 4. 电台侧固定 38400

| 机型 | 固件 | 操作 | 存储 |
|---|---|---|---|
| K1 / K5 V3 | LBJRADIO **v5.6.19** | 无需设置（固件无速率菜单） | K 头 UART 固定 38400 |
| K5 V1 | k5lbj **v1.1.2+** | 无需设置（固件无速率菜单） | K 头 UART 固定 38400 |

- 2026-12-15 起固件删除速率菜单：K 头线、K 头蓝牙适配器都直接用 38400；适配器侧由 `AE10 = 00 96 00 00` 对齐。
- 发布镜像：`LBJRADIO-cn.v5.6.19-pa4.bin`、`LBJRADIO-font.v5.6.19-pa4.bin`、`k5lbj-v1.1.2.bin`。

## 5. 使用示例

### 5.1 Python + bleak（最小可用）

```python
import asyncio
from bleak import BleakClient, BleakScanner

BASE = "-0000-1000-8000-00805f9b34fb"
FF02, FF01, AE10 = (f"0000{x}{BASE}" for x in ("ff02", "ff01", "ae10"))

OBF = bytes([0x16,0x6C,0x14,0xE6,0x2E,0x91,0x0D,0x40,0x21,0x35,0xD5,0x40,0x13,0x03,0xE9,0x80])

def crc16(d):
    c = 0
    for b in d:
        c ^= b << 8
        for _ in range(8):
            c = ((c << 1) ^ 0x1021) & 0xFFFF if c & 0x8000 else (c << 1) & 0xFFFF
    return c

def frame(msg, payload=b""):
    n = 4 + len(payload)
    n += n & 1
    b = bytearray(8 + n)
    b[0:2] = b"\xAB\xCD"
    b[2:4] = n.to_bytes(2, "little")
    b[4:6] = msg.to_bytes(2, "little")
    b[6:8] = len(payload).to_bytes(2, "little")
    b[8:8+len(payload)] = payload
    b[4+n:6+n] = crc16(b[4:4+n]).to_bytes(2, "little")
    for i in range(n + 2):
        b[4+i] ^= OBF[i % 16]
    b[6+n:8+n] = b"\xDC\xBA"
    return bytes(b)

def decode(raw):
    n = int.from_bytes(raw[2:4], "little")
    body = bytearray(raw[4:4+n+2])
    for i in range(len(body)):
        body[i] ^= OBF[i % 16]
    return int.from_bytes(body[0:2], "little"), bytes(body[4:4+int.from_bytes(body[2:4], "little")])

async def main():
    dev = next(d for d in await BleakScanner.discover(timeout=10)
               if (d.name or "").strip() == "BF_Writer_CD22")
    async with BleakClient(dev) as c:
        if int.from_bytes(await c.read_gatt_char(AE10), "little") != 38400:
            await c.write_gatt_char(AE10, (38400).to_bytes(4, "little"), response=True)
        rx = bytearray()
        await c.start_notify(FF01, lambda _c, d: rx.extend(d))
        await c.write_gatt_char(FF02, frame(0x0514, b"\x11\x22\x33\x44"), response=False)
        await asyncio.sleep(0.5)
        if not rx:
            print("无应答：检查 AE10=38400、电台 K 头速率 38400")
            return
        t, p = decode(bytes(rx))
        print(f"type=0x{t:04X} payload={p.rstrip(b'\x00')!r}")   # type=0x0515 payload=b'BD8CKF v5.6.20'

asyncio.run(main())
```

### 5.2 手工验证（nRF Connect / Web Bluetooth 控制台）

1. 连 `BF_Writer_CD22 `。
2. 写 `AE10` = `00 96 00 00`，读回应为 `00 96 00 00`。
3. 开 `FF01` indicate。
4. 往 `FF02` 写 `ab cd 08 00 02 69 10 e6 3f b3 3e 04 cd a5 dc ba`（`0x0514` 握手）。
5. `FF01` 应收到 48 字节：`ab cd 28 00 03 69 30 e6 ... dc ba`（`0x0515`，内容 `BD8CKF v5.6.20`）。

### 5.3 各平台注意

- 写 `FF02` 必须用 without-response（它没有 with-response 属性）。
- 订阅 `FF01`：Web Bluetooth `startNotifications()`；Android 写 CCCD `0x2902`。
- 通知可能分片（20 B）也可能合并，按 `AB CD` + size 流式重组，别假设一条通知 = 一帧。
- 适配器同时只接一个 BLE 主机，测前退出手机 App。
- Web Bluetooth `optionalServices` 要带 `0xff00`；选路先认 `FF02/FF01`，`AE10` 永不作数据写口；参考 `lbjradioweb/_offline/railtnc/js/ble.js`。

## 6. 上层协议

### 6.1 K1 / K5 V3（LBJ 固件）：VCP 帧

```
AB CD | size(2 LE) | body(size 字节，整体 XOR) | DC BA
```

- body 明文 = `msgType(2 LE) | dataLen(2 LE) | data(dataLen) | 可选 1B 填充 | CRC16(2 LE)`
- `size` = 4 + dataLen，奇数补 1 成偶数；整帧长 = `8 + size`
- CRC16：CCITT `0x1021`，初值 0，覆盖明文 `msgType..填充`
- XOR：`msgType` 到 CRC 结束（`size + 2` 字节）循环异或：

```
16 6C 14 E6 2E 91 0D 40 21 35 D5 40 13 03 E9 80
```

- **电台只应答加密帧**，明文帧 0 回包。

`0x0514` 握手 → `0x0515` 版本（payload 4 字节，实测 `11 22 33 44` 即可）：

```
请求：ab cd 08 00 02 69 10 e6 3f b3 3e 04 cd a5 dc ba
应答：ab cd 28 00 03 69 30 e6 6c d5 35 03 6a 73 f5 36
      26 2d df ae 24 5c 14 e6 2e 91 0d 40 21 35 d5 40
      13 03 e9 80 16 6c 14 e6 2e 91 0d 40 de ca dc ba
```

解码：`type=0x0515`，`dataLen=36`，payload = `"BD8CKF v5.6.20"` + 22 个 `0x00`。

`0x0740` 轮询 → `0x0741` 记录：

- 主机发 `frame(0x0740)`（12 B，无 payload）；电台回一个 `0x0741`（dataLen ≤117，长包 152 B）。
- K 头无 DTR，**电台不主动推**，只能轮询：发 `0x0740` → 最多等 150 ms → 补足 200 ms 再发下一包（38400 下 152 B 约 40 ms，9600 下 158 ms）。

### 6.2 UV-5R：protocol2

| 步骤 | 发送 | 期望回复 |
|---|---|---|
| 握手 | `50 BB FF 20 12 07`（发 7 字节 `50 BB FF 20 12 07 25` 也行） | `06` |
| 步骤 2 | `02` | `AA 30 76 04 00 05 20 DD` |
| 步骤 3 | `06` | `06` |
| 读 | `53` + 地址 3B 大端 + 长度 1B（如 `53 00 00 40`） | `58` + 地址 + 长度 + 数据 |
| 写 | `58` + 地址 3B 大端 + 长度 1B + 数据 | `06` |

UV-5R 不说 `0x0514`，拿 `0x0514` 敲它 0 回包不说明任何问题。

### 6.3 开机提示音噪声

K1 开机时 `FF01` 会推约 0.5–2 KB 的 13 字节周期数据：

```
00 fc fc e0 e0 1c 00 e0 e0 e0 e0 e0 fe
```

与电台串口速率无关，时长等于开机提示音（约 165 ms）。是提示音被模块 RX 当串口数据收，**不是协议帧**，按 `AB CD` 重新同步即可。

## 7. 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 任何握手 0 回包 | AE10 是 `00 00 00 00` | 写 `AE10 = 00 96 00 00` |
| 写了 AE10 仍 0 回包 | 电台 K 头串口不是 38400 | 确认固件为固定 38400 的版本 |
| 写什么立刻回什么，内容相同 | 写到了 `AE01` 回环 | 换 `FF02` 写、`FF01` 收 |
| 改过 AE10 后全静默 | AE10 被写成别的速率 | 读回并改回 38400 |
| 开机 FF01 涌出一堆周期字节 | 提示音噪声 | 忽略，按帧头同步 |
| `0x0514` 敲 UV-5R 没反应 | 5R 用 protocol2 | 用 §6.2 |
| 回显正常但电台不应答 | 选错口 / 波特率 / 协议不对 | 以 `0x0515`/`0x0741` 为准 |
| 只收到半截帧 | 通知被分片 | 流式重组 |

## 8. 未测 / 未解

- `0xAE10 = 00000000` 的硬件含义；38400 / 9600 / 115200 以外的速率。
- `0xAE04`、`0xAE3A/AE3B/AE3C`、广播 `0xBF98` 的用途。
- 适配器没有找到“读版本”命令。
- K5 V1 的 9600 档未上机实测。
