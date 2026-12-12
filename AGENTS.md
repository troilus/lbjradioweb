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
每车所有收到的位置按时间直线连接，旧点小且灰，最新点带标签。顶栏“连接 USB”左边有一个
禁用的“连接蓝牙”占位按钮，留给以后的蓝牙传输，没有任何点击处理。

## 固件归档

`archive/` 下 K5/K6 V1 的 `k5lbj-*.bin` / `k5tdcs-*.bin` 一律发布 packed 镜像
（k5-f4 的构建产物 `f4hwn.*.packed.bin`：`0x2000` 插 16 字节版本块、全镜像 XOR、
末尾 CRC16）。页面用 `js/k5-firmware.js` 识别并先解包再写，所以文件名和版本号不变，
不要加 `-packed` 后缀，否则 `catalog.js` 会出现重复版本。LBJRADIO 的 K1 镜像走
7.00.07 DFU，保持 raw。

版本后缀必须带分隔符：`js/catalog.js` 的 `splitVersionedName()` 只在 `v<版本>`
后面紧跟 `.` / `_` / `-` 时才认后缀，`...v5.6.11dev.bin` 会被解析成版本 5.6 +
后缀 `.11dev`，在列表里排到 5.6.10 之下；写成 `...v5.6.11-dev.bin` 才是 5.6.11。

## APK 归档

`archive/LBJCompanion-v0.0.1.apk` / `archive/LBJCompanion-v0.0.2.apk` /
`archive/LBJCompanion-v0.0.3.apk` 是 Android「LBJ固件伴侣」的签名包（K1/K5 V3 走
USB Type-C 直连或 K 头写频线，K10 Pro 可走蓝牙或 USB）。0.0.2 修了地图页原生
AndroidView 盖住顶部三个标签的问题；0.0.3 加了 K 头写频线（CH340 / CP210x /
FTDI / PL2303，38400 8N1）。文件名里的版本必须和 App 的 `versionName` 一致；
升版本时新增文件，不要覆盖旧包。APK 在 `.gitattributes` 里按 binary 处理，
避免 Git 做换行转换。

下载页是站内工具页（`data-route="companion"`，`js/view-companion.js` +
`css/companion.css`）：复用 `catalog.loadApks()` 从 archive 根目录取最新 APK，
显示版本和大小；没有 APK 时按钮置灰，iOS 按钮固定「敬请期待」。

## 蓝牙调试台（/ble-debug）

`ble-debug/` 是独立的 Web Bluetooth 调试页（`index.html` + `vcp.js` + `ble-debug.js`
+ `ble-debug.css`），入口是「LBJ固件伴侣」页的第三张卡片，不经站内 SPA。
用途：验证宝峰 A1D 这类 BLE 透传适配器能不能给 K1/K5 V3 当写频/监视链路。

- A1D 的透传服务是 `000050FF-0000-1000-8000-00805F9B34FB`（从 OLA APK 逆出），
  **不是** K10 固件的 `0xFF12`；App 报“未找到 FF12 服务”对 A1D 是正常的。
- Web Bluetooth 只能访问 `requestDevice()` 时列进 `optionalServices` 的服务，
  页面因此维护一个已知透传服务的超集；写入/通知特征按属性自动挑，0x50FF 优先。
  GAP/GATT（0x1800/0x1801）在 Chrome 的 GATT blocklist 里，不能请求。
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
