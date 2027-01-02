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
2026-12-14 反过来：直连报 `Recv failure: Connection was reset`，改用
`git -c http.proxy=socks5h://127.0.0.1:10810 push origin main` 一次成功——两种形式
都试一遍，别只信其中一种。

## 部署

本站是 GitHub Pages（`lbj.xanyi.eu.org`），从 `main` 分支根目录发布。改动只有 commit + push 到 `main` 后才会在线上生效，通常 1–2 分钟重建；验证线上效果前先确认已推送。

## 顶栏机型开关

顶栏主题按钮左边的三个按钮（`js/device-profiles.js` + `js/ui.js`）只过滤左栏入口：
`k5v1` → 3 个铁路入口，`k1v3`（默认）→ 除 V1 解码外全部（10 个），`k10` → 校准、
固件刷写、字库、信道编辑器、应用（按这个顺序，`css/studio.css` 用 flex order 排）、
运行列车查询 + 伴侣 APP。K10 与 K1 共用 calibration/flash/channels 视图，按 0x0515
的 HardwareModel/CalibrationFormat（2/2）识别 K10。
选择存 `deviceProfile`；新增导航项必须写 `data-devices`，否则默认机型下不显示。
隐藏项仍可直接用 `#route` 打开；切换机型时当前页若不可见，会跳到该机型第一个可见页。
`applyDeviceProfile()` 会设置 `body[data-device]` 并派发 `uvtools:devicechange`，
flash 目录据此按机型过滤（K1 隐藏 `k10.*`，K10 只显示 `k10.*`）。

## 离线网页版（RAIL TNC ZIP）

页面源码在 `_offline/railtnc/`（`index.html` + `css/` + `js/`）。`_offline/` 以下划线
开头，GitHub Pages 的 Jekyll 构建不下发（已实测 `/_offline/...` 是 404），所以线上
入口是由源码生成的单文件 `tnc/index.html`（URL `/tnc/`），伴侣页「网页版」卡片里的
「在线使用」直接打开它。生成脚本会把 CSS 和所有 JS 内联；地图数据不塞进 HTML，
首次打开地图时从 `https://cr.xanyi.eu.org/` 按需加载（`RAILTNC_DATA_BASE`）。

离线分发物仍是 `archive/RAILTNC-offline-v<版本>.zip`，从「LBJ固件伴侣APP」页下载。
解压后双击 `index.html` 即可：file:// 是安全上下文，Edge/Chrome 下
`isSecureContext` 为真、`navigator.serial.getPorts()` 正常返回（不是 SecurityError）、
`navigator.bluetooth.getAvailability()` 为 true，localStorage 也可写，不需要本地服务器。

- 生成在线单文件：`python _offline/build_single.py`（输出 `tnc/index.html`）。
- 重打包离线 ZIP：`python _offline/build_zip.py --proxy socks5h://127.0.0.1:10810`。
  版本号在 `_offline/version.txt`；ZIP 名必须是 `RAILTNC-offline-v<数字>...zip`，
  `js/catalog.js` 的 `parseOfflineZipName()` 只认这个形状，伴侣页从 archive 列表
  直接取最新一个，不额外花 API 请求。
- 版本历史：`1.0.0` 是首个离线 ZIP（离线资料、接收日志、原始报文、TDCS 按车次
  合并、USB 38400）；`1.0.1` 加「连接蓝牙」（K 头 BLE 适配器，见下一条）。归档里
  旧 ZIP 保留，不覆盖。
  1.0.6：手机窄屏（≤720px）改卡片列表（同数据源，桌面表格不变，详情全屏），
  默认隐藏无车次号的原始码卡片（工具栏「显示原始码」开关）；LBJ 解析/合并对齐
  Android（RailRecord.lbj + RailRepository.entryIndex：非报告地址仅原始码、
  1234008 跳过、详情借用只显示 D846*、车号冲突不并、10 分钟借用窗、合并只写
  本页字段、车次去前导零）；K 头 BLE 页面切后台暂停轮询、回前台重新握手；
  顶部显示距最后一条记录。
  1.1.0：新增「成就」标签（`js/achievements.js`，安卓 `AchievementEngine.kt` 的
  JS 移植）：同一份 `archive/achievements.json`（344 项）与 `archive/rail_lines.json`
  （OpenRailwayMap 线路编号 2345 条）；状态/导出 JSON/`LBJK-AC-1:` 分享码与安卓
  App 互通（localStorage 键 `railtnc-achv-v1`）；成就页顶部显示/复制/生成用户 ID
  （UUID）、可设用户名，导入（文件/粘贴分享码）、导出 JSON、复制分享码、刷新列表；
  局段/运行时长/车站（线路+公里标前后各 1 站）/区间线路在时刻表加载后补全（按钮
  「加载时刻表补全」）；旧记录首次回填一次；清空解码记录不影响成就。离线 ZIP 的
  `data/` 多了 `achievements.js` / `rail_lines.js`（`window.RAIL_ACHIEVEMENTS` /
  `window.RAIL_LINES`）。
  1.1.1：按用户要求暂时隐藏挂牌机车（命名机车）成就：`archive/achievements.json` 升
  revision 5（331 项，去掉 `named` 分类、13 项命名机车成就与 `namedLocos` 表；暂存于
  App 仓库 `android/achievements-named-pending.json`），离线 ZIP 同步重打包。
  1.1.2：网页标签与 App 侧栏/标题统一写作「成就(测试)」。
  1.1.3：成就规则按 TB/T 3325-2013 与用户样本（`js/fixtures/lbj_samples.json` /
  `tdcs_samples.json`，回放脚本 `js/fixtures/card_audit.js`）修订为 revision 6（318 项）：
  信号机种类全图鉴 5 种（出站/进站/通过/预告/容许）、信号机 7 种、乘务 4 种；删除
  TDCS 方向类（帧内无方向字段）、帧数/页级与无效页彩蛋成就；TDCS 全字段齐全卡、
  RSSI 阈值调整（LBJ ≥-90 / ≤-120，TDCS ≥-85）、机车号/司机号/计长难度调整。
  1.1.4：修复旧 LBJ 卡片迁移后缺少 trainNumber 被当成 rawOnly 隐藏的问题。
  1.1.5：成就引擎改为合并卡片口径（状态 `model: 2`，旧统计首次加载自动从卡片重建）：
  每张合并卡片只计一次，重复页/帧不再累加；LBJ 只采用有效短半段（车次/速度/公里标
  无乱码）与完整详情半段（8 位车号、已知车型、线路、经纬度），TDCS 全部 CRC 帧有效，
  测试帧只计 `tdcs.test`；负公里标不计入 `tdcs.maxKm`，未知车型代码不计入图鉴，
  车站按 station+stationExt、司机按 driver+driverExt 计；LBJ 车次类型仅在前缀解出时
  计；达成次数 = 满足条件的卡片数。用户样本回放（`achievements.test.js` 最后一组）
  解锁 60/318。成就页：未解锁卡片灰显，新增状态筛选下拉（全部 / 仅已解锁 / 仅未解锁），
  去掉 UUID 显示与「复制 ID / 生成新 ID」按钮，最 · 纪录可收起（状态存 localStorage）。
  1.1.6：修复旧版合并卡被迁移成「详情单页」的问题（`det=true, merged=false` 且带
  详情字段的旧卡恢复 `hasShort/hasDetail`；已被 1.0.6 写成 `sessTrainKey` 的卡从
  `sessKey/Speed/Km` 恢复；真正的新版详情单页仍显示 `D846*`）；`pageKind()` 改按
  `hasShort/hasDetail` 显示合并/详情/短块，`mergeEntry()` 不再用最后一页覆盖页类型；
  每张卡的原始页列表随 `localStorage` 持久化（安卓 `rawPages/rawPageTimes` 口径，
  TDCS 原始帧字节也保留）。
  1.1.7：成就列表按用户 H 列意见升 revision 7（仍 318 项）：删除「只言片语 / 见微知著 /
  走南闯北 / 纵横千里 / 回文车次 / 车次数字全图鉴 / 数字收藏家」7 项；LBJ 与 TDCS 速度
  成就统一为 `=0` 加 `≥90/120/140/160/200/250/300/350` 八档（规则与 repeat 都改 `>=`），
  TDCS `≥80` 改为 `≥90`；样本回放解锁 61/318。
  1.1.8：线路统计修正（状态 `model: 3`，旧统计首次加载自动重建）：`routes` 只保留
  真实 LBJ 详情线路，时刻表车站线路只进 `ttLines`，不再进「线路」收集或线路图鉴；
  每张卡同一条时刻表线路只计一次；LBJ 线路增加乱码校验（拒绝 `? ] [ �` 等），
  过滤「成都孰]?」这类线路。成就页工具栏只保留「加载时刻表补全」，去掉导入/导出/
  分享码/刷新/导入文本，并显示时刻表下载进度条（在线按字节，离线按文件阶段）。
  1.1.9：成就线路增加图鉴容错匹配（1–2 字误差/多余标点归并到规范线路），匹配不到
  但名字像真实线路的进 `unmatchedRoutes`，不计入 `routes`/线路图鉴成就；状态升
  `model: 4` 重建一次。网页成就页去掉用户名，恢复成就导入/导出，并增加 LBJ/TDCS
  卡片记录导入/导出（`lbj-cards` JSON，只合并不覆盖；导入后同步成就统计）。
  1.1.10：线路容错匹配平局修正（优先前缀/最短规范名，`京沪闲`/`京沪限`→京沪，
  `津山嫌（`/`津山线e`/`津山闲`→津山）；状态升 `model: 5`，旧 model 4 只做线路
  集合清理（保留其他统计），导入旧成就数据时同样重新解析线路并清除旧线路类解锁。
  1.1.11：蓝牙支持 K10 原厂协议（`js/stock.js`）：连接时先按 GATT 方言（`FF12` = K10
  自带模块，`FF00`+`AE10` = K 头适配器）决定握手顺序，K10 先试原厂 `0x02BC→0x02BD`、
  K 头先试 K5 `0x0514→0x0515`，两种都不回才是位流模式；原厂帧是 CRC-16/0x8408 明文，
  `0x0744` 主动推送与 `0x0741` 轮询共用一份 body 解析，原厂链路轮询降到 1 s（推送优先），
  `FF12` 的长写按 20 B 分片，原厂链路上「电台设置/信道编辑」按钮禁用（只走 K5，需 USB-C）。
  1.1.12：K10 网页刷机支持 packed 固件（先解包再校验 K10 向量表，raw 本地文件仍可）；
  固件列表选中 RailRadio 0.0.3 时显示更新日志；`0x0514` 时间戳改用 Unix 秒给固件对时。
  根因修正：`FFF2` 只转发 Write Without Response（Write Request 被模块静默丢弃），
  K10 一律先发无回执写，特性不支持（NotSupportedError）时才退回 ack；`link.writeType` 会打进调试日志。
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

- `/tnc/` 新增“导入电台LBJLOG”“导入电台TNCLOG”两个按钮：经 0x0738 读取
  0x018000/0x01C000 两个 16 KiB 日志区，`_offline/railtnc/js/radio-log.js`
  解析记录，TNC 的 45 B 原始帧再交给 `RailTdcs.parse()`。导入条目带
  `imported`/`importKey`，不和实时卡片合并，也不触发新数据提示；`ENTRY_KEEP`
  提高到 600 以容纳 512 条 LBJ + 256 条 TNC 日志。改完运行
  `python _offline/build_single.py` 重新生成 `tnc/index.html`。
- **K 头蓝牙适配器**（BF_Writer CD22 等）：`js/ble.js` 选路顺序是 `0xFF12`（K10）→
  `0xFF02` 写 / `0xFF01` indicate → 同服务 writeNR+notify → 同服务 write+notify →
  回环 → 兜底，`AE10` 永不作为写口。`0xFF00` 里的 `AE01/AE02` 是 BLE 层回环；
  **`AE10` 是模块串口波特率（小端 u32，单位 Hz，掉电丢失：上电回 0，每次连接都要写）**，出厂/上电读出来是
  `00 00 00 00`，**不是 38400**。Ola Radio APP（`com.aewt.app.friends`，`libapp.so`
  里有 `写入波特率数据:`）每次连接都会先写它；不写这一步，适配器一个字节都不转发，
  K1/5R/K5 全部 0 回包（2026-12 实测）。`ble.js` 的 `connect()` 现在若发现 `AE10`
  就先写 `00 96 00 00`（= 38400，已是 38400 则不重写），`link.baud` 带回实际值。
  BLE 轮询按 Android APP：发 `0x0740` → 最多等 150 ms 等这一包的 `0x0741` → 补足
  200 ms；USB 仍是 200 ms `setInterval`。38400 就是 K1 原厂 K 头速率，电台不需要
  改任何菜单（5.6.19 固件即可用）；Web Bluetooth 本身没有波特率参数，失败提示只
  陈述“电台没应答”的两种可能。
  注：UV-5R 不说 `0x0514`（它用 `50 BB FF 20 12 07 25` → `06`、`02` → `AA 30 76
  04 00 05 20 DD`、`'S'/'X'` 读写），拿 `0x0514` 去敲 5R 拿到的 0 回包不算证据。

- **K10 自带蓝牙与网页的原厂协议支持**：K10 固件的蓝牙只收原厂明文帧
  `AB CD | n u16 | payload(cmd u16 + len u16 + body) | CRC-16/0x8408 | DC BA`
  （`_offline/railtnc/js/stock.js`），没有 XOR，也没有 2 字节对齐填充；`0x0514/0x051B`
  在蓝牙上不响应，同一台机器走 USB-C 时仍是 K5 协议。页面 `identify()` 先看 GATT 方言
  （`FF12` 先原厂、`FF00` 先 K5），失败再试另一种，都不回才切位流模式；握手回包
  body[18..19] = `2/2` 即 `HardwareModel`/`CalibrationFormat` = UV-K10 Pro。解码页由固件
  `0x0744` 主动推送（body 与 `0x0741` 完全相同），`0x0740` 只是兜底：固件在回包排队
  （`K10_BLE_TxBusy`）时直接丢推送，所以原厂链路轮询放慢到 1 s。主机→电台的原厂帧都很短
  （`0x02BC` 20 B、`0x0740` 12 B），超过 20 B 必须由 `ble.js` 按 MTU-23 分片。
  **`FFF2` 只转发 Write Without Response**：Write Request（ack）在 GATT 层成功但模块
  不送给电台（2026-12-24 PC BLE 实测：0x02BC/0x0740 用 ack 写 0 通知，Write Command
  立即回 0x02BD/0x0741）。`ble.js` 的规则是 K10 及 K 头先发无回执写，只有特性没有
  `writeValueWithoutResponse`（或抛出异常）时才退回 ack；`link.writeType` 会打进调试日志。
- **TDCS 合并**：一个车次号一张卡，不限时间（和 Android 一致）；最新一帧整帧覆盖
  速度/公里标/车站等字段，车次种类只在新帧解出可打印字符时覆盖；`hits` 累加。
  页面加载 localStorage 后先 `TdcsStore.coalesce()`，把旧版 500 ms 规则留下的
  同车次重复行并到最新一行（保留最新 id，不触发新卡闪烁）。
- **接收日志**（`_offline/railtnc/js/rail_log.js`）：400 行环形缓冲，每行 `HH:mm:ss.SSS TAG 内容`；
  0x0741 body 打 `POLL`/`PUSH`（按 150 ms 轮询窗口区分；K 头适配器不推送，
  一律 `POLL`）和解码后的页内容，落表判定
  打 `短/详 … -> 新卡 #3` / `并入 #3`；空轮询只计数不打印，避免 5 Hz 冲掉日志。
  摘要常显 `收 N(推P/轮Q) · 丢 D · 已发 · 坏帧`，支持复制/清空。
- **详情里的原始报文**：LBJ 详情列出该卡 `entry.raw` 的全部页（旧→新，65 字合并页
  拆成短 15 + 详 50 两行、共用时间戳）；TDCS 详情列出 `tdcsStore.raw` 里同车次最近
  20 帧的时间和速度/公里标。
- **填充短页**：`----- --- -----` 这种 BCH 正常但数据位全是填充符的短页只进原始页，
  不建表、不更新会话短块；车次字段只取数字，避免借用上一张详情的前缀显示成
  `C-----`。加载旧 localStorage 时会 `LbjStore.prune()` 清掉这类历史行。

## 本地 APRS 英文页（`_offline/aprs/`）

- 独立本地页面，不发布、不进 ZIP、不加导航：`_offline/aprs/index.html`（英文），
  桌面 Chrome/Edge 可直接 `file://` 打开；安卓 `file://` 被拒 Web Bluetooth 时用
  本地 HTTP（`python -m http.server`）打开。
- 配合固件仓 `App/apps/kisstncble/` 的 `KISSTNCBLE.app`（纯 overlay，直驱 K 头
  USART1/DMA，不改固件；K 头固定 38400）。`js/ble.js` 是 `_offline/railtnc/js/ble.js`
  的 K 头精简版：只认 `0xFF00` 的 `FF02/FF01/AE10`，每次连接写 `AE10=38400`
  （`00 96 00 00`），KISS 帧按 20 B 分片写 `FF02`，`FF01` 通知喂 `KissParser`。
- 模块：`kiss.js`（KISS 分帧/转义）、`ax25.js`（AX.25 UI 帧，无 FCS）、
  `aprs.js`（非压缩/压缩位置、状态、消息、对象、天气、遥测；未知类型保留原文）、
  `ble.js`、`app.js`（收包表/详情、发位置/消息/状态，设置存 localStorage，收包只存
  内存最多 300 条）。测试：`node --test _offline/aprs/js/*.test.js`。
- 注意 APRS 消息 info 是 `:` + 9 字符收件人 + `:` + 正文（正文从下标 11 开始，
  下标 10 是第二个冒号）；收件人不足 9 字符补空格。KISS 数据帧不带 FCS（电台
  KISSTNCBLE 收时校验并剥离、发时加）。

## 固件归档

`archive/` 下 K5/K6 V1 的 `k5lbj-*.bin` / `k5tdcs-*.bin` 一律发布 packed 镜像
（k5-f4 的构建产物 `f4hwn.*.packed.bin`：`0x2000` 插 16 字节版本块、全镜像 XOR、
末尾 CRC16）。页面用 `js/k5-firmware.js` 识别并先解包再写，所以文件名和版本号不变，
不要加 `-packed` 后缀，否则 `catalog.js` 会出现重复版本。LBJRADIO 的 K1 镜像走
7.00.07 DFU，保持 raw。
K10 的 `k10.railradio.v*.bin` 同样发布 packed 镜像（v0.0.3 起）：
官方 CPS 直接认这个格式，打包脚本在 K10 仓库 `tools/fw-pack.py`
（`*RAILRADIO <ver>` 版本块）。网页 `prepareK10Firmware()` 先用 `k5-firmware.js`
解包再做 K10 向量表/链接校验；选 packed 固件时“仅下载”仍保存原始 packed 文件。
K10 固件 v0.0.5 起用 `ENABLE_FEAT_F4HWN_OVERLAY_RESUME=OFF` 编译（K10 仓库 `default`
preset）：取消了应用续跑日志，在 App 里旋钮关机后开机回到普通信道界面，App 启动时
也不再写 PY25Q16 security register 1；`js/view-flash.js` 的 `changelogKeyForEntry()`
按版本号给出更新日志，发新版时要在 `locales/*.js` 加 `flashChangelogK10V00x`。
LBJRADIO-cn / LBJRADIO-font 5.6.23 的更新日志 key 是
`flashChangelogLbjV5623`；LBJRADIO-font 5.6.24 是 `flashChangelogLbjV5624`，
5.6.25 是 `flashChangelogLbjV5625`，5.6.26 是 `flashChangelogLbjV5626`，
5.6.27（LBJRADIO-font）是 `flashChangelogLbjV5627`，5.6.28 是
`flashChangelogLbjV5628`（去掉多系统支持、TDCS/TDC 统一为 TNC、TNC 日志保存），
5.6.29 是 `flashChangelogLbjV5629`（过滤选项、TNC 日志 6/9 翻页）。
车次日志页有“读取列车接近预警日志”（LBJ，0x018000..0x01BFFF，512×32 B）和
“读取车次号校核日志”（TNC，0x01C000..0x01FFFF，256×64 B，原始 45 B 帧）两个
按钮，分别导出 CSV/原始 16 KiB 镜像；`js/lbj-log.js` 和 `js/tnc-log.js` 保持与
固件记录格式一致。
（`locales/zh.js`，网站仅中文）。
LBJRADIO-cn 停在 5.6.23，不再更新。
`k5lbj-v1.1.2` 起老 K5 的 K 头写频线（38400）也能用网页/APP 的 `0x0740` 轮询收
解码页（帧格式与 K1 相同）；没有 USB-C 数据，也没有主动 `0x0741` 推送。
（2026-12-15 曾发布过带 K 头速率菜单的 LBJRADIO v5.6.20 与 k5lbj v1.1.3，后因
适配器 `AE10` 可直接设成 38400、电台无需改菜单而全部撤销：固件回到 LBJRADIO
v5.6.19 / k5lbj v1.1.2，`archive/` 里也没有那两个 5.6.20 包和 v1.1.3。）

版本后缀必须带分隔符：`js/catalog.js` 的 `splitVersionedName()` 只在 `v<版本>`
后面紧跟 `.` / `_` / `-` 时才认后缀，`...v5.6.11dev.bin` 会被解析成版本 5.6 +
后缀 `.11dev`，在列表里排到 5.6.10 之下；写成 `...v5.6.11-dev.bin` 才是 5.6.11。

## APK 归档

`archive/LBJCompanion-v*.apk` 是 Android「LBJ固件伴侣」的签名包（K1/K5 V3 走
USB Type-C 直连或 K 头写频线，K10 Pro 可走蓝牙或 USB）。文件名里的版本必须和
App 的 `versionName` 一致；升版本时新增文件，不要覆盖旧包。APK 在
`.gitattributes` 里按 binary 处理，避免 Git 做换行转换。

`archive/LBJCompanion-latest.json` 是 App 内「检查更新」读取的清单：
`{version, versionCode, published, url, notes[]}`；每次发版和 APK 一起更新，
`url` 必须是 https，`versionCode` 要大于旧包，`notes` 是给用户看的条目。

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
- 0.0.9：修复无车次号的短报文被误当成车次（`-----` 归入「仅原始码」并默认
  隐藏，地图不再显示）；新增启动/手动「检查更新」和「交流反馈」；支持 K 头
  蓝牙写频器（BF_Writer 等，AE10 自动写 9600）；卡片时间显示年月日；设置页
  补充连接提示。
- 0.0.10：K 头蓝牙适配器改用 38400（AE10 写 `00 96 00 00`）；修复 AE10
  写入失败/无回复（先读 AE10，等 CCCD/MTU 就绪再握手）。其余同 0.0.9。
- 0.0.11：车次时刻与经由（卡片底部展开完整时刻表/经由，按卡片公里标高亮当前
  站；设置里「车次/经由数据」可手动更新 cr.xanyi.eu.org 的数据）；变车次贯通
  （V996/V997 共用完整路线、详情「车次」列、换号站旧号/新号、调向站「调」、
  地图合并成一条轨迹）；地图按天查看（日期条，保留当天全部定位点）、记录上限
  300→9999；记录页筛选（记录类型 + 车次类别，默认全不选＝全部，数量联动）；
  通知改为高优先级渠道、带声音振动并加「测试通知」；记录页切回保留滚动位置、
  卡片距离补刷；修复展开串号；删除 KENSPD 提示；筛选面板/滑杆/弹窗改蓝白；
  设置页把车次数据移到连接下面、诊断移到最后。
- 0.1.0：主界面只留「记录 / 地图」，右上角 ☰ 打开右侧抽屉（时刻经由信息 / 设置 /
  固件工具 / 频率编辑器 / 电台设置），抽屉禁用滑动手势、子页面不显示 ☰；
  设置新增「机型」（K5/K6 V1 或 K1 / K5/K6 V3），未选机型时三个工具不可用；
  新增时刻经由信息（一个搜索框查车次/车站/线路，车次整页时刻表，别名/换车次号码
  也可命中，站点/线路倒排索引在更新或升级后自动建立）；固件工具（刷固件、刷字库、
  刷车型车次表、导出校准），支持从 lbj.xanyi.eu.org/archive 线上加载固件/字库/表
  （固件默认最新 5 个，-dev/-test 标“测试”，接口限流回退缓存）；电台设置（按机型
  读写 EEPROM，只写改过的块）；频率编辑器（K1 1024 / V1 200 个信道，只写改动）。
  程序会话由 RadioToolLink 独占，进入工具会先断开接收链路。
- 0.1.1：工具页支持 K 头 BLE 适配器（进入暂停 0x0740 轮询、退出恢复；刷固件先监听 0x0518
  最多 60 秒，无应答则中止并提示改用 USB）；时刻经由信息支持「A B」区间查询（stop_index
  自连接，先 A 后 B，显示发到时刻/历时/区间 km/站数）；「列车预警」改名「列车接近预警」。
- 0.1.2：通知新增「仅关键词提醒」（可添加多个车型/车次/车号关键词，不区分大小写
  子串命中；「仅新车次」仍同时生效）；记录页查看历史消息时不再自动跳回第一张卡片，
  顶部居中显示「回到顶部」/「x个新卡片」悬浮标签，点击滚回顶部并清空计数。

下载页是站内工具页（`data-route="companion"`，`js/view-companion.js` +
`css/companion.css`）：复用 `catalog.loadApks()` 从 archive 根目录取最新 APK，
显示版本和大小；没有 APK 时按钮置灰。iOS 卡片写「仅支持侧载」，按钮固定
「暂不提供下载」——不上架 App Store，也不在站内分发 IPA。

更新日志按卡片分开：三张卡片各带自己的 `<details class="companion-changelog">`
（安卓列 APK 版本、网页列 ZIP 版本、iOS 不列），默认折叠，`css/companion.css`
的 `.companion-changelog` 保证三栏高度一致。原来页面下方那个统一的「版本更新」
区块已删除，新增版本时直接往对应卡片的列表顶部加一项；安卓卡片只写 APK 的内容，
不要把网页版的功能记到 APK 名下。

## 蓝牙调试台（/ble-debug）

`ble-debug/` 是独立的 Web Bluetooth 调试页（`index.html` + `vcp.js` + `ble-debug.js`
+ `ble-debug.css`），不经站内 SPA。下载页不再放它的入口（2026-12 按用户要求去掉），
需要时直接访问 `/ble-debug/`。
用途：验证宝峰 BF_Writer 这类 BLE 透传适配器能不能给 K1/K5 V3 当写频/监视链路。

- **数据口是 `0xFF02`（writeNR，主机→电台）→ `0xFF01`（indicate，电台→主机）**，
  **但连接后必须先往 `0xAE10` 写模块串口波特率**（小端 u32，Hz；`00 96 00 00` =
  38400）。实测打通：写完 38400，K1（原厂/5.6.19 速率就是 38400）`0x0514` 回
  `0x0515` + `BD8CKF v5.6.20`（约 60 ms）；写 9600 + K1 在 9600 也通过（更早的
  5.6.20 速率菜单测试）。UV-5R 上写 9600 后 `50 BB FF 20 12 07 25` → `06`、`02` →
  `AA 30 76 04 00 05 20 DD`、`06` → `06`、`53 00 00 40` → `58 00 00 40` + 64 B
  EEPROM。写成 `00 C2 01 00`（115200）同一台 5R 立刻 0 回包，改回 9600 又通。
- **`0xAE01/0xAE02` 是 BLE 层回环**：写什么原样回什么，8 B 和 244 B 的延迟都是
  ~15 ms（= 一个连接间隔），与长度无关。如果真是 UART，244 B 在 38400 下要 63 ms、
  在 9600 下要 254 ms。所以**回声不能证明任何数据到达电台**，早期“扫描到 3 帧就是
  通了”的结论作废。
- **`0xAE10` 是模块串口波特率**（u32 LE，Hz，掉电丢失，每次连接都要写）：读出 `00 00 00 00` 就是
  没配过，不是 38400，这时模块不转发任何字节，K1/5R/K5 全部 0 回包。写
  `00 96 00 00`（38400）立刻恢复；写完读回校验。寄存器不校验取值（1200 … 3M 写
  什么读回什么），所以读回一致不能证明模块 UART 真出这个速率，只能端到端测。
  `0xAE04` 一直静默，`0xAE3A/AE3B/AE3C` 是第二组、未使用（AE3B 写握手只回 1 个
  `FE`）。
- `AE00/AE01/AE02` 这三个 UUID 出现在 AEWT「Friends」APK（= Ola Radio，
  `com.aewt.app.friends`）的 dex 里，属于 `com.jieli.jl_bt_ota`（杰理 OTA SDK），
  **不是电台数据通道**。但 APP 的 Flutter 快照 `libapp.so` 里有 `ff02`/`ff01`/
  `ae10`/`bf98`/`ffe0`/`ffe1` 字面量和 `写入波特率数据:`/`波特率的值为:`/
  `波特率修改成功`/`写入波特率失败:`，`assets/jsons/model_config.json` 的"外置蓝牙
  模块"表按机型给 `baudRate`（UV-5R 系列无、V12D/1901D 9600、5RH/PRO/K5PLUS
  115200）——**这个 baudRate 就是它写进 `AE10` 的值**，之前"只对 USB 有意义"的
  判断作废。APP 的机型表里没有 K1（有 BF-K5PLUS/BF-K7 等），协议表
  `assets/jsons/all_protocols.json` 里 UV-5R 是 `50 BB FF 20 12 07 25` 那套，
  `0x0514` 是 K1/K5 这套，两者别混。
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
- 适配器的电台侧串口由 `AE10` 设成 **38400**，正好等于 K1 原厂 K 头速率，所以
  K1 不需要改任何菜单（5.6.19 固件即可用，2026-12-15 实测 `0x0514` → `0x0515`
  `BD8CKF v5.6.20`）。之前为此加的 K 头速率菜单（5.6.20 / k5lbj v1.1.3）已撤销；
  K1 的 K 头 UART 硬件上限是 48 MHz / BRR 16 位（约 732 baud … 3 Mbaud，见
  `App/driver/uart.c`），但固件只开放过 38400/9600 两档。

## 字库写入页

左侧「刷写字库」（`data-route="font"`）由 `js/view-font.js` + `js/font-image.js` 驱动，
只用 0x073A 擦除、0x073C 每 128 B 写入、0x073E 每 4 KiB CRC-32 校验，目标固定为
16×16 `0x18E000`（261,696 B）和 8×8 `0x1CE000`（65,424 B）。`archive/fonts/*.fon`
比固件多一个尾部 CRLF（各多 2 B），加载时必须先去掉再按大小判定。固件拒绝擦写
`0x010000` 校准扇区，页面也只允许这两个固定基址，不要改成任意地址写入。

K10 标签的「字库」（`data-route="k10assets"`，`js/view-k10assets.js`，侧栏名“字库”，页面仍含车次车型表）
走 RailRadio 的 `0x0742..0x0749` 资产协议，不能用上面的 K1 `0x073A/073C/073E`：

- 先 `0x0514` 握手，再 `0x0742` 查询资产区（返回 `base=0x160000`、`size=0xA0000`、
  `sector=0x1000`、`chunk=128`）。`0x0744` 擦扇区、`0x0746` 写块、`0x0748` 读回，
  命令里的偏移是**相对 `0x160000`**，不是绝对地址。
- 目标：16×16 `0x160000`（偏移 `0x00000`）、8×8 `0x1A0000`（`0x40000`）、
  车次类别表 `0x1B0000`（`0x50000`）、车型对照表 `0x1B1000`（`0x51000`）。
  表文件仍用 `archive/tables/*.bin`（`_offline/build_tables.py` 生成，magic LBJT/LBJM）。
  K1 另有线路时刻表 `archive/tables/rail-routes.bin`（`_offline/build_routes.py`
  从 cr.xanyi.eu.org 生成，magic LBJS+LBJX+LBJA+LBJR，分段写入 `0x013000` 8 KiB、
  `0x015000` 4 KiB（记录溢出）、`0x016000` 8 KiB（别名 D563->D562 等）与
  `0x1DE000` 136 KiB，后者占用 Sonic 4K 预留区）；`js/radio-tables.js` 用
  `segments` 描述，K10 的 `K10_TABLES` 仍只有前两张表。
  K1 还有机车配属表 `archive/tables/loco-alloc.bin`（`_offline/build_loco_alloc.py`
  从 `leaf2006/CR-Locomotive-Allocation` 的 `data/raw_result.json` 生成，magic
  LBJL，80 KiB，写入 `0x164000`，占原 pooled app 区前 20 页；pool 改为
  `0x178000..0x18DFFF`、页 118..139，`js/radio-format.js` 的
  `APP_POOL_PAGE_FIRST` 已同步改为 118）。数据源使用 fork
  `troilus/CR-Locomotive-Allocation`（补了 FXD3-J/FXD1-J 下关站列表抓取），
  `lbjradioweb` 的 `.github/workflows/update-loco-alloc.yml` 是手动触发的重建
  并提交 `loco-alloc.bin` 的 Action。刷写字库页把基础表、线路时刻表和机车配属表
  分成三个独立加载/写入区块；`LBJR`/`LBJL` 头 offset 28 存数据版本，加载后
  状态行和左下角 `数据版本：线路 YYYYMMDD / 配属 YYYYMMDD` 显示。
- 页面逐块写完后用 `0x0748` 读回逐字节校验；K10 固件没有 `0x073E` CRC 命令。
  `js/font-image.js` / `js/radio-tables.js` 分别暴露 `K10_FONTS` / `K10_TABLES`，
  默认 `FONTS` / `TABLES` 保持 K1 地址不变。

## 校准字段表

`js/calibration-fields.js` 把校准备份读到的 512 字节逐字段解码，K1（`0xB000`，物理
`0x010000`）和 K5/K6 V1（`0x1E00`）共用同一张表，块内偏移一样，只有基址不同。
K10 的 `kind="k10"` 解码 4096 字节 RFPARA 扇区（基址 `0x20000`）：清噪 7×12 i16
（+0x000）、功率 7×16 u8（+0x0A8）、校准块 +0x118（电池 6×u16、RSSI trim A/B、
mic 5×u8、XTAL、volume/dac）。字段名和偏移来自固件 `SETTINGS_LoadCalibration()` 与
CHIRP/`tools/k10cal.py`，改字段先核对那几处。页面是中文单语，文案直接写在模块里，
不经过 `locales/`。

K10 校准走专用 `0x0770..0x0779`（`serial.js` 的 `k10CalibrationInfo/readK10Calibration/
writeK10Calibration`）：备份 4096 B `uv-k10pro-calibration.dat`，恢复分 begin/write/
commit，固件按 CRC32 校验并带恢复日志；K1 的 0x051B/0x051D 512 B 流程不变。
K10 固件刷写走 `js/serial.js` 的 K10 工厂 bootloader（`0x02c0` beacon、`0x02d8`
unlock、`0x02c1` write、`0x02c2` ack，CRC16/X25，appBase `0x08002000`，120 KiB
补 `0xFF` 到 480×256 B），`view-flash.js` 先用 `detectBootloader()` 区分 K1/K10。
`archive/k10.railradio.v0.0.2.bin` 是 0.0.2 发布镜像（0.0.1 用旧 CMakeCache 构建，没有编入
DW_MAINONLY/RAILPUSH，已撤下）；固件目录缓存键 `firmware.v4`。K10 固件用 WSL GCC 13
（`PATH=/tmp/armwrap13:$PATH cmake --preset RailRadio`）构建，改 preset 后必须重新 configure。
K10 信道编辑器复用 1024 条 0x051B/0x051D EEPROM，但调制只有 FM/AM/USB/BYP/RAW/
LBJ/TDC，且隐藏扫描列表列（保留属性位）。

## RAILRX 应用与 K10 应用页

- RAILRX（LBJ + TDCS 二合一）已从 K1 的应用页撤下：`archive/apps/RAILRX.v0.0.*.app`
  还在（header v2，分页），但 `js/catalog.js` 的 `HIDDEN_APP_PATTERN` 把它和
  K10 专用的 `Broadcast` / `GPSInfo` 一起从扁平列表里过滤掉，不再显示、也没有使用说明。
- `archive/apps/LBJRX-for-f4hwn-8.0.0.v0.5.0.app`（`LBJ RX 8.0.0`，分页，代码 4580 B
  → 2 个代码页，root 3020 B + 叶 708/808 B，窗口 0x400）和
  `TDCSRX-for-f4hwn-8.0.0.v0.4.0.app`（`TDCS RX 8.0.0`，3936 B）来自 K10 固件仓
  `App/apps/lbj`、`App/apps/tdcsrx`，中文标签是 app 自带 8×8 字模（`App/apps/cn8.bin`），
  不依赖固件中文字库；同一份文件在 F4HWN 8.0.0 的 K1 与 K10 上都能装能跑。
  `humanizeBase()` 把文件名映射成 header 名（`LBJ RX 8.0.0`），`findNewestFor()`
  才能把电台上的名字对上新版本。
- K1 标签的「应用」（`js/view-apps.js`）遇到 header v2 时走 `writePooledApp`：
  代码页只能取 `0x178000..0x18DFFF`（页 118..139，避开 `0x162000` 车型表、
  `0x164000..0x177FFF` 机车配属表与 `0x18E000` 字库），用 `0x073A/0x073C`
  原始擦写（固件的 `0x0734` 仍是物理写），
  写 map（`0x64`，`format.appPoolMapBytes`）→ 资源 → 代码 → header 最后。
- K10 标签的「应用」（`data-route="k10apps"`，`js/view-k10apps.js`）提供 Broadcast、
  GPSInfo、LBJ RX 8.0.0 与 TDCS RX 8.0.0 四个应用（`archive/apps/GPSInfo.v1.0.app` 由 K10 固件仓
  `App/apps/gpsinfo` 用 WSL GCC 13 编译，分页 app，header v2），按上游 F4HWN 8.0.0
  的池协议安装：192 槽（`0x2EC000 + n*4 KiB`）、384 页（0..255 从 `0x2EC000` 上行，
  256..383 从 `0x160000` 下行），`0x0732` 的 Data[1] 为模式（0 头页 / 2 擦 map 页），
  `0x0734` 逻辑偏移写、`0x0760` 逻辑读、`0x0736` 校验。`js/serial.js` 为此新增了
  `appEraseMode` / `appReadChunk` / `appSetOrder`。GPSInfo 需要 K10 菜单 GPS 开启。
- K1 应用页（`#apps-content`）不再有 `#railrxManual`（整节已删，`js/ui.js` 里搬
  移它的那段也去掉了）；LBJ RX / TDCS RX 的说明改在 K10 应用页的 `<p>` 里，
  K1 页只多一句“8.0.0 应用需要原版 F4HWN 8.0.0，5.6/5.7 固件用 5.x 版”。
