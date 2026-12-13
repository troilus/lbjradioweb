# AGENTS.md

## 网络代理

本机访问 GitHub / `raw.githubusercontent.com` 等外网需要走本机 SOCKS5 代理：

- 代理地址：`socks5h://127.0.0.1:10810`
- curl：`curl --proxy socks5h://127.0.0.1:10810 ...`
- git：`git -c http.proxy=socks5h://127.0.0.1:10810 push ...`（或 `git config --global http.proxy socks5h://127.0.0.1:10810`）

无需再向用户确认代理地址。

但 2026-11 实测本机全局 `http.proxy` 是 `127.0.0.1:10809`，走它推送会
`OpenSSL SSL_connect: SSL_ERROR_SYSCALL`；直连反而能通，用
`git -c http.proxy= -c https.proxy= push origin main`。推不通时先去掉代理再试一次。

## 部署

本站是 GitHub Pages（`lbj.xanyi.eu.org`），从 `main` 分支根目录发布。改动只有 commit + push 到 `main` 后才会在线上生效，通常 1–2 分钟重建；验证线上效果前先确认已推送。

## LBJ固件伴侣页面（/tnc）

`tnc/` 是 LBJ固件伴侣网页（`index.html` + `css/` + `js/`），由左侧栏「LBJ固件伴侣」打开；
车次/线路数据不在本站维护，页面运行时从 `https://cr.xanyi.eu.org/routes.js` / `meta.js`
用 `<script>` 读取，所以 `tnc/` 下没有 `data/` 目录。页面不提供 CSV/JSON 导出，时钟在
顶栏最左侧。详情在页面下半页三栏显示，地图默认只画点选的车，头栏勾选“显示所有车辆”才画全部；
每车所有收到的位置按时间直线连接，旧点小且灰，最新点带标签。顶栏“连接 USB”左边是
“连接蓝牙”（Web Bluetooth，K10），两种传输互斥，先断开再换。串口按 38400 打开：
电台 CDC 忽略波特率，K 头写频线（CH340，38400）正好也是这个速度。K 头没有固件的
主动 `0x0741` 推送，只有 `0x0740` 轮询，取到的页面相同。

- **TDCS 合并**：一个车次号一张卡，不限时间（和 Android 一致）；最新一帧整帧覆盖
  速度/公里标/车站等字段，车次种类只在新帧解出可打印字符时覆盖；`hits` 累加。
  页面加载 localStorage 后先 `TdcsStore.coalesce()`，把旧版 500 ms 规则留下的
  同车次重复行并到最新一行（保留最新 id，不触发新卡闪烁）。
- **接收日志**（`tnc/js/rail_log.js`）：400 行环形缓冲，每行 `HH:mm:ss.SSS TAG 内容`；
  0x0741 body 打 `POLL`/`PUSH`（按 150 ms 轮询窗口区分）和解码后的页内容，落表判定
  打 `短/详 … -> 新卡 #3` / `并入 #3`；空轮询只计数不打印，避免 5 Hz 冲掉日志。
  摘要常显 `收 N(推P/轮Q) · 丢 D · 已发 · 坏帧`，支持复制/清空。
- **详情里的原始报文**：LBJ 详情列出该卡 `entry.raw` 的全部页（旧→新，65 字合并页
  拆成短 15 + 详 50 两行、共用时间戳）；TDCS 详情列出 `tdcsStore.raw` 里同车次最近
  20 帧的时间和速度/公里标。
- **填充短页**：`----- --- -----` 这种 BCH 正常但数据位全是填充符的短页只进原始页，
  不建表、不更新会话短块；车次字段只取数字，避免借用上一张详情的前缀显示成
  `C-----`。加载旧 localStorage 时会 `LbjStore.prune()` 清掉这类历史行。

## 固件归档

`archive/` 下 K5/K6 V1 的 `k5lbj-*.bin` / `k5tdcs-*.bin` 一律发布 packed 镜像
（k5-f4 的构建产物 `f4hwn.*.packed.bin`：`0x2000` 插 16 字节版本块、全镜像 XOR、
末尾 CRC16）。页面用 `js/k5-firmware.js` 识别并先解包再写，所以文件名和版本号不变，
不要加 `-packed` 后缀，否则 `catalog.js` 会出现重复版本。LBJRADIO 的 K1 镜像走
7.00.07 DFU，保持 raw。
`k5lbj-v1.1.2` 起老 K5 的 K 头写频线（38400）也能用网页/APP 的 `0x0740` 轮询收
解码页（帧格式与 K1 相同）；没有 USB-C 数据，也没有主动 `0x0741` 推送。

版本后缀必须带分隔符：`js/catalog.js` 的 `splitVersionedName()` 只在 `v<版本>`
后面紧跟 `.` / `_` / `-` 时才认后缀，`...v5.6.11dev.bin` 会被解析成版本 5.6 +
后缀 `.11dev`，在列表里排到 5.6.10 之下；写成 `...v5.6.11-dev.bin` 才是 5.6.11。

## APK 归档

`archive/LBJCompanion-v*.apk` 是 Android「LBJ固件伴侣」的签名包（K1/K5 V3 走
USB Type-C 直连或 K 头写频线，K10 Pro 可走蓝牙或 USB）。文件名里的版本必须和
App 的 `versionName` 一致；升版本时新增文件，不要覆盖旧包。APK 在
`.gitattributes` 里按 binary 处理，避免 Git 做换行转换。

- 0.0.2：修地图页原生 AndroidView 盖住顶部三个标签。
- 0.0.3：加 K 头写频线（CH340 / CP210x / FTDI / PL2303，38400 8N1）。
- 0.0.4：接收调试日志、详情页借用车次、同车次合并修正。
- 0.0.5：原始码带接收时刻、日志显示报文内容、卡片编号、重复 46105 合并、
  地图瓦片内存/磁盘缓存（512 MB 上限，设置里可看大小并清理）。
- 0.0.6：详情并入后卡片立即变「短+详」（合并改成换新对象，StateFlow 才会
  发更新）；地图默认视野深两级、上限 20（z18 以上 overzoom）、瓦片域名
  `wprd0x`；点有位置的卡片居中到该车最新定位并高亮；有手机定位时卡片显示
  `距离 x.x km`；TDCS 按车次号永久合并（跨天），启动时清掉旧重复卡。
  0.0.6 曾用同一版本号重编过一次（加入 TDCS 合并），以 archive 里的文件为准。
- 0.0.7：地图叠加 OpenRailwayMap 铁路线路图层（默认开，设置里可关）。ORM 瓦片
  是 WGS-84，按每块瓦片中心转 GCJ-02 后绘制，和高德底图/列车点对齐；图层取到
  z19，超过后 overzoom；与底图共用 512 MB 瓦片缓存；开启时地图左下角显示
  `© OpenRailwayMap · © OpenStreetMap` 署名。
  同日重编过一次（版本号仍 0.0.7）：先等高德瓦片加载完再下铁路、两层分开的
  线程池与内存缓存、失败瓦片静默退避（修掉重画死循环导致的狂闪）、z<10 不加载
  铁路、铁路瓦片按 256 px 解码并预取下一级；地图视图跨 tab/重启记忆；调试日志
  默认关闭（设置里开启）；地图上的列车标记不再可点——以 archive 里的文件为准。

下载页是站内工具页（`data-route="companion"`，`js/view-companion.js` +
`css/companion.css`）：复用 `catalog.loadApks()` 从 archive 根目录取最新 APK，
显示版本和大小；没有 APK 时按钮置灰。iOS 卡片写「仅支持侧载」，按钮固定
「暂不提供下载」——不上架 App Store，也不在站内分发 IPA。

## 蓝牙调试台（/ble-debug）

`ble-debug/` 是独立的 Web Bluetooth 调试页（`index.html` + `vcp.js` + `ble-debug.js`
+ `ble-debug.css`），不经站内 SPA。下载页不再放它的入口（2026-12 按用户要求去掉），
需要时直接访问 `/ble-debug/`。
用途：验证宝峰 A1D 这类 BLE 透传适配器能不能给 K1/K5 V3 当写频/监视链路。

- A1D 的数据口是 OLA 那一对：服务 `0xAE00`、写 `0xAE01`（无响应写）、收 `0xAE02`
  （notify）；同一模块也可能把它们挂在 `0xFF00` 服务下，还带 `0xAE04`（notify）、
  `0xAE10`（read/write）、`0xFF01`（indicate）、`0xFF02`（writeNR）。OLA 的 dex 里
  只有 `AE00/AE01/AE02` 和 CCCD 字符串，`AE04/AE10/FF0x` 一次都没出现，所以数据口
  按特征对识别，**不要按服务 UUID 认**。`0x50FF` 是早期误判，不是透传口。
- 选路顺序：`AE01` → `FF02` → 同服务内 writeNR+notify → 同服务内有 notify →
  `0x50FF` → 任意 write → 第一个可写。早期版本让“带响应写”优先，结果全写进了
  `AE10`（模块配置寄存器），0x0740 自然没有回包。
- 通知可能同时来自 AE02/AE04/FF01，Web Bluetooth 里三路都会订阅，但每个特征单独
  一份解析缓冲（`restByChar`），只把“解码通道”那一路喂给 VCP 解析器；否则三条流
  交错会破坏帧同步。“通道扫描”会临时全部参与解码，逐个写口发 2×0x0740+1×0x0514，
  汇总“写口 → 哪个通知特征 → 什么帧”，用来现场定位数据口。
- `vcp.js` 是 K1/K5 的 VCP 帧（`AB CD | size | XOR(cmd|len|body|crc) | DC BA`，
  CRC-16/0x1021；`0x0740` 轮询、`0x0514` 握手，时间戳用秒）。K10 的 BLE 方言
  （CRC-16/0x8408、无 XOR、服务 0xFF12）不要喂给它。
- 结论只陈述事实：收到 `0x0741` / `0x0515` 才说明 38400 下能透传；没回包时分不清
  “A1D 是 9600”“不是透传固件”“K 头没接好”，要按导出的日志判断，别在页面里
  猜一个结论。

## 字库写入页

左侧「刷写字库」（`data-route="font"`）由 `js/view-font.js` + `js/font-image.js` 驱动，
只用 0x073A 擦除、0x073C 每 128 B 写入、0x073E 每 4 KiB CRC-32 校验，目标固定为
16×16 `0x18E000`（261,696 B）和 8×8 `0x1CE000`（65,424 B）。`archive/fonts/*.fon`
比固件多一个尾部 CRLF（各多 2 B），加载时必须先去掉再按大小判定。固件拒绝擦写
`0x010000` 校准扇区，页面也只允许这两个固定基址，不要改成任意地址写入。

## 校准字段表

`js/calibration-fields.js` 把校准备份读到的 512 字节逐字段解码，K1（`0xB000`，物理
`0x010000`）和 K5/K6 V1（`0x1E00`）共用同一张表，块内偏移一样，只有基址不同。
字段名和偏移来自固件 `SETTINGS_LoadCalibration()` 与这套固件的 CHIRP 模块，
改字段先核对那两处。页面是中文单语，文案直接写在模块里，不经过 `locales/`。
