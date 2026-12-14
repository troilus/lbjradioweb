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

## 顶栏机型开关

顶栏主题按钮左边的三个按钮（`js/device-profiles.js` + `js/ui.js`）只过滤左栏入口：
`k5v1` → 3 个铁路入口，`k1v3`（默认）→ 除 V1 解码外全部（10 个），`k10` → 2 个
（运行列车查询 + 伴侣 APP）。
选择存 `deviceProfile`；新增导航项必须写 `data-devices`，否则默认机型下不显示。
隐藏项仍可直接用 `#route` 打开；切换机型时当前页若不可见，会跳到该机型第一个可见页。

## 离线网页版（RAIL TNC ZIP）

页面源码在 `_offline/railtnc/`（`index.html` + `css/` + `js/`）。`_offline/` 以下划线
开头，GitHub Pages 的 Jekyll 构建不下发（已实测 `/_offline/...` 与 `/tnc/` 都是 404），
所以线上既没有入口也没有 URL；唯一分发物是
`archive/RAILTNC-offline-v<版本>.zip`，从「LBJ固件伴侣APP」页下载。解压后双击
`index.html` 即可：file:// 是安全上下文，Edge/Chrome 下 `isSecureContext` 为真、
`navigator.serial.getPorts()` 正常返回（不是 SecurityError）、
`navigator.bluetooth.getAvailability()` 为 true，localStorage 也可写，不需要本地服务器。

- 重打包：`python _offline/build_zip.py --proxy socks5h://127.0.0.1:10810`。版本号在
  `_offline/version.txt`；ZIP 名必须是 `RAILTNC-offline-v<数字>...zip`，
  `js/catalog.js` 的 `parseOfflineZipName()` 只认这个形状，伴侣页从 archive 列表
  直接取最新一个，不额外花 API 请求。
- 车次/线路资料不进仓库：脚本每次从 `https://cr.xanyi.eu.org/` 拉最新的 `routes.js`
  （8.5 MB）/ `meta.js`（1.1 MB）打进 ZIP 的 `data/`，页面由 `ensureMapData()` 以
  `<script src="data/...">` 注入（file:// 下 fetch/XHR 会被拦）。ZIP 约 1.7 MB；
  2026-12 首次打包的资料版本是 `20261127`。
- 地图瓦片默认关闭（`RailMap.create({ tilesEnabled: false })`，详情头勾选
  「加载在线地图」才 `setTiles(true)`，不持久化），所以离线打开时零网络请求；瓦片
  不可用时 `map.js` 按数据包围盒画投影视图。这条是「所有数据在本地，不会外发」的
  保证，不要把默认值改回去。
- 和固件仓库 `tools/railtnc/` 是两份拷贝，那边更旧（没有接收日志、38400、瓦片、
  TDCS 合并修正）；改页面只改 `_offline/railtnc/`，跑
  `node --test _offline/railtnc/js/*.test.js`。页面其余行为（TDCS 合并、接收日志、
  原始报文、填充短页）见固件仓库 AGENTS.md 的 RAIL TNC 一节。

- **TDCS 合并**：一个车次号一张卡，不限时间（和 Android 一致）；最新一帧整帧覆盖
  速度/公里标/车站等字段，车次种类只在新帧解出可打印字符时覆盖；`hits` 累加。
  页面加载 localStorage 后先 `TdcsStore.coalesce()`，把旧版 500 ms 规则留下的
  同车次重复行并到最新一行（保留最新 id，不触发新卡闪烁）。
- **接收日志**（`_offline/railtnc/js/rail_log.js`）：400 行环形缓冲，每行 `HH:mm:ss.SSS TAG 内容`；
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

同目录的 `RAILTNC-offline-v*.zip` 是离线网页版（见上节），同样升版本时新增文件、
不覆盖旧包；`*.zip` 也已在 `.gitattributes` 里标成 binary。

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
- 0.0.8：底图按屏幕密度绘制（街道名不再偏小），设置里新增底图字号滑杆
  （50%–150%）和列车车次标签大小滑杆（8–20sp）；最大缩放从 20 降到 19。
  新增车次通知：只推送解码完整的记录，可选「仅新车次」（同一车次每天一次）
  或每条完整记录都提醒；Android 13+ 开启时申请通知权限。
  卡片长按可收藏（星标），收藏不会被「清空全部记录」删掉，也不受 300 条上限
  影响；本人定位标记加大；新记录只在出现新车次时闪动，切换标签不再重闪；
  没有车次信息的记录归入「仅原始码」，默认隐藏——以 archive 里的文件为准。

下载页是站内工具页（`data-route="companion"`，`js/view-companion.js` +
`css/companion.css`）：复用 `catalog.loadApks()` 从 archive 根目录取最新 APK，
显示版本和大小；没有 APK 时按钮置灰。iOS 卡片写「仅支持侧载」，按钮固定
「暂不提供下载」——不上架 App Store，也不在站内分发 IPA。

## 蓝牙调试台（/ble-debug）

`ble-debug/` 是独立的 Web Bluetooth 调试页（`index.html` + `vcp.js` + `ble-debug.js`
+ `ble-debug.css`），不经站内 SPA。下载页不再放它的入口（2026-12 按用户要求去掉），
需要时直接访问 `/ble-debug/`。
用途：验证宝峰 BF_Writer 这类 BLE 透传适配器能不能给 K1/K5 V3 当写频/监视链路。

- **数据口是 `0xFF02`（writeNR，主机→电台）→ `0xFF01`（indicate，电台→主机）**，
  实测打通：K1 在 9600 下发 `0x0740` 能收到完整 `0x0741`（117 B，含 RAIL 记录），
  `0x0514` 回 `0x0515` + `BD8CKF v5.6.19`。UV-5R 上同样打通（宝峰 `protocol2`：
  握手 `50 BB FF 20 12 07 25` → `06`，`02` → `AA 30 76 04 00 05 20 DD`）。
- **`0xAE01/0xAE02` 是 BLE 层回环**：写什么原样回什么，8 B 和 244 B 的延迟都是
  ~15 ms（= 一个连接间隔），与长度无关。如果真是 UART，244 B 在 38400 下要 63 ms、
  在 9600 下要 254 ms。所以**回声不能证明任何数据到达电台**，早期“扫描到 3 帧就是
  通了”的结论作废。`0xAE10` 是模块 4 字节配置寄存器（读出 `00 00 00 00`），
  `0xAE04` 一直静默，`0xAE3A/AE3B/AE3C` 是第二组、未使用（AE3B 写握手只回 1 个 `FE`）。
- `AE00/AE01/AE02` 这三个 UUID 出现在 AEWT「Friends」APK 的 dex 里，但它们属于
  `com.jieli.jl_bt_ota`（杰理 OTA SDK，升级模块自身固件用），**不是电台数据通道**。
  该 App 自己（Flutter + `read_write_radio` 插件）不硬编码任何 BLE 服务/特征 UUID，
  是通用发现的；每型号的 `baudRate`（9600 / 115200）只对 USB 串口有意义。
- 选路顺序：`FF02` → `AE01` → 同服务内 writeNR+notify → 同服务内有 notify →
  `0x50FF` → 任意 write → 第一个可写。早期版本让“带响应写”优先，结果全写进了
  `0xAE10`（模块配置寄存器），0x0740 自然没有回包。
- 通知可能同时来自 FF01/AE02/AE04/AE3C，Web Bluetooth 里都会订阅，但每个特征单独
  一份解析缓冲（`restByChar`），只把“解码通道”那一路喂给 VCP 解析器；否则多条流
  交错会破坏帧同步。“通道扫描”会临时全部参与解码，逐个写口发 2×0x0740+1×0x0514，
  汇总“写口 → 回声 N / 真实回复 N”。**回声按命令号识别**：镜像回来的帧解析出来
  就是 `0x0740`/`0x0514` 本身，只有 `0x0741`/`0x0515` 才算真实回复。
- `vcp.js` 是 K1/K5 的 VCP 帧（`AB CD | size | XOR(cmd|len|body|crc) | DC BA`，
  CRC-16/0x1021；`0x0740` 轮询、`0x0514` 握手，时间戳用秒）。K10 的 BLE 方言
  （CRC-16/0x8408、无 XOR、服务 0xFF12）不要喂给它。
- 结论只陈述事实：收到 `0x0741` / `0x0515` 才说明链路通；没回包时分不清
  “波特率不对”“K 头没接好”，要按导出的日志判断，别在页面里猜一个结论。
- 该适配器串口是 **9600**（宝峰 CPS 速率），K1/K5 原厂固件是 **38400**；要在 K1 上
  用它必须让 K 头 UART 跑 9600（`App/driver/uart.c:102`，K1 仓库另有 9600 测试固件）。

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
