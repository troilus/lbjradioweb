# 离线网页版（RAIL TNC）

这个页面有两个分发方式：

- 在线单文件：`_offline/build_single.py` 把 CSS/JS 内联成 `tnc/index.html`，线上地址
  `https://lbj.xanyi.eu.org/tnc/`；伴侣页的「在线使用」按钮直接打开。
- 离线 ZIP：`archive/RAILTNC-offline-v<ver>.zip`，从「LBJ固件伴侣APP」页面下载，
  解压后双击 `index.html` 就能用，不需要本地服务器。

`_offline/` 以下划线开头，GitHub Pages 的 Jekyll 构建不会把它发到线上，
所以 `https://lbj.xanyi.eu.org/_offline/railtnc/index.html` 应该是 404。

## 重打包

```powershell
python _offline/build_single.py
python _offline/build_zip.py --proxy socks5h://127.0.0.1:10810
```

- 在线单文件把页面里的 `<link>` / `<script src>` 全部内联；车次/线路资料不内联，
  在线版通过 `RAILTNC_DATA_BASE` 从 `https://cr.xanyi.eu.org/` 按需加载。
- ZIP 版本号来自 `_offline/version.txt`，也可以 `--version 1.1.0` 临时覆盖；文件名必须
  是 `RAILTNC-offline-v<数字>[-.]<...>.zip`，`js/catalog.js` 的
  `parseOfflineZipName()` 只认这个形状。
- 车次/线路资料（`routes.js` 8.5 MB、`meta.js` 1.1 MB）不进仓库，脚本每次从
  `https://cr.xanyi.eu.org/` 拉最新版打进 ZIP 的 `data/`。想复用已下载的副本就
  `--data-dir <目录>`。
- 打包前先在 `_offline/railtnc/` 改页面，改完跑
  `node --test _offline/railtnc/js/*.test.js`。
- ZIP 用固定时间戳 + deflate 9，输入不变时字节可复现。

## 和固件仓库的关系

`../uv-k1-k5v3-firmware-custom-f4/tools/railtnc/` 是同名页面的另一份拷贝，已经比
这里旧（少了接收日志、38400 波特率、高德瓦片、TDCS 合并修正）。这次搬家没有合并
两份，改动只做在本目录；要同步得先把那边的测试跑通。

## 离线约定

- 车次/线路表从 `data/routes.js` / `data/meta.js` 读（`js/app.js` 的
  `ensureMapData()`），`<script src>` 方式注入，file:// 下 fetch/XHR 会被拦。
- 地图瓦片默认关闭：`RailMap.create({ tilesEnabled: false })`，勾选详情里的
  「加载在线地图」才 `setTiles(true)`，不持久化，每次打开都是关。瓦片不可用时
  `map.js` 本来就会退到按数据包围盒的投影视图。

## 蓝牙（K 头适配器）

- `js/ble.js` 的选路顺序不是"第一个可写 + 第一个可通知"：BF_Writer 的 `0xFF00`
  里同时有 `FF02`（写）/`FF01`（indicate）、`AE01/AE02`（BLE 层回环，写什么原样
  回什么）和 `AE10`（模块串口波特率）。按属性乱选会选到回环或配置口，链路看着
  通、电台一帧都收不到。优先级：`FF12`（K10）→ `FF02/FF01` → 同服务 writeNR +
  notify → 同服务 write + notify → 回环 → 兜底，且 `AE10` 永不作为写口。
- **`AE10` = 模块串口波特率（小端 u32，Hz，掉电丢失：上电后回 `00 00 00 00`，每次连接都要写）**。出厂读出来是
  `00 00 00 00`，不是 38400；不写它适配器一个字节都不转发（K1/5R/K5 全 0 回包）。
  Ola Radio APP 每次连接都先写它，`connect()` 也照做：有 `AE10` 就先写
  `00 96 00 00`（38400），已经是 38400 就不重写。
- 适配器电台侧串口设成 **38400**，和 K1 原厂 K 头速率一致，所以电台不用改任何
  菜单（K1 5.6.19 固件即可用；实测 K1 在 38400 下 `0x0514` → `0x0515`）。
  Web Bluetooth 本身没有波特率参数。`js/app.js` 的 BLE 轮询按 Android APP 的
  做法：发 `0x0740`、最多等 150 ms 等这一包的 `0x0741`、补足 200 ms 再发下一包
  （38400 下一包 152 B 回复约 40 ms）。USB 仍是 200 ms 的 `setInterval`。
- 页面能读到的只有链路本身；"没回包"分不清波特率不对和适配器没插好，所以
  失败提示只陈述这两种可能，不做结论（和 `ble-debug/` 的约定一致）。

## 本地 APRS 英文页（`_offline/aprs/`）

- 独立页面，只放本地：双击 `_offline/aprs/index.html` 打开（桌面 Chrome/Edge
  的 `file://` 可用 Web Bluetooth；安卓 `file://` 被拒时用本地 HTTP 打开）。
  不进 ZIP、不加站点导航。
- 配合固件仓 `App/apps/kisstncble/` 的 `KISSTNCBLE.app`（纯 overlay，不改
  固件；K 头 UART 固定 38400）：Web Bluetooth 连 BF_Writer CD22，每次连接写
  `AE10 = 38400`，KISS 数据帧 20 B 分片写 `FF02`、从 `FF01` 收。
- 页面功能：收包表（时间/源/目标路径/类型/摘要）、点开看解码字段和原始 AX.25、
  发位置信标（支持浏览器定位）、发 APRS 消息、发状态；设置存 localStorage，
  收包只存内存（最多 300 条），不联网。
- `js/kiss.js` / `js/ax25.js` / `js/aprs.js` / `js/ble.js` / `js/app.js`，
  测试 `node --test _offline/aprs/js/*.test.js`（KISS、AX.25、APRS、假 GATT
  的 AE10/分片/回环/断连）。`js/ble.js` 是 `_offline/railtnc/js/ble.js` 的
  K 头专用精简版（只服务 `0xFF00` 的 `FF02/FF01/AE10`）。
