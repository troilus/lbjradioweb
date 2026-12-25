# LBJ 车次日志 · 网页版导出工具

`tools/lbj_log.py` 的浏览器版本：用 **Web Serial** 直接连对讲机，把外部 flash
`0x018000..0x01FFFF`（1024 条 × 32 字节）里的 LBJ 车次日志读回来，在页面上列成表格，
导出 CSV 或原始 32 KiB 镜像。

同一个页面还提供以下页面（外观与 UV Studio 一致）：

| 侧栏 | 作用 |
| --- | --- |
| **使用说明** | LBJ / TDCS 固件与 APP 的操作、快捷键和菜单速查（默认页） |
| **校准备份** | 备份 / 恢复设备专属的 EEPROM 校准数据 |
| **刷固件** | DFU 模式整机刷写固件（会覆盖主固件） |
| **多固件** | 把多个固件写进外部 flash 的插槽，开机按住 `MENU` 选择 |
| **管理安装 APP** | 把 `.app` 覆盖程序装进外部 flash 的应用槽，电台 `F + 7` 菜单启动 |
| **LBJ 车次日志** | 读取 / 导出车次日志（本页只读） |
| **K5/K6 V1 LBJ/TDCS 解码** | 给 V1 版 UV-K5/K6 刷 LBJ/TDCS 解码固件（旧版引导程序，K 头线） |
| **运行列车查询** | 外链，新标签页打开 `https://cr.xanyi.eu.org/` |

页面外观、布局、串口连接方式**照搬 UV Studio**（`armel.github.io/uvstudio`）：同一套
顶栏 / 侧栏 / 状态胶囊 / 主题切换 / 表格 / 进度条 / Console，同一套
`0x0514` 握手，以及同样的重试与地址校验。**LBJ 车次日志不需要任何固件改动**
（`0x0738` 由 `ENABLE_FEAT_F4HWN_EXT_FLASH_RW` 提供，Fusion / LBJRadio 预设已开启）。

## 打开

用桌面版 **Chrome / Edge / Opera** 打开 `index.html`
（双击即可，`file://` 也能用 Web Serial；`http://localhost` 亦可）。

- 先把 UV Studio / K5Viewer 关掉 —— 串口同一时刻只能被一个页面占用。
- 连接电台：信道编辑、刷固件、校准备份、多固件、APP 管理可用 USB-C（Type-C）数据线或
  K 头写频线；读取车次日志和刷字库需要 K 头写频线。
- 车次日志、校准备份、多固件、APP 都在电台正常开机状态下操作；刷固件需要先进入 DFU 模式
  （按住 `PTT` 开机）。
- 八个页面通过地址栏 hash 切换：`#guide`、`#calibration`、`#flash`、`#slots`、`#apps`、`#channels`、`#lbj-log`、`#k5tdcs`。

### 使用说明

侧栏第一项，打开页面时默认显示。内容按「刷机之前 → 快速上手 → 设置菜单 → 中文字体」
组织，正文只写中文；页面本身不涉及串口操作。中文字体一节提供刷写命令和
`archive/fonts/` 下的脚本、字库下载。

### 校准备份

1. **备份** 页签点 **读取校准数据**：页面通过 `0x051B` 按 16 字节分块读出 512 字节
   EEPROM 校准数据，完成后出现 `calibration.dat` 下载链接。
2. **恢复** 页签选择本机的 `.dat`（必须正好 512 字节），确认后通过 `0x051D` 写回，
   最后用 `0x05DD` 重启电台。

校准数据的地址由 `0x0514` 返回的固件版本决定：v5 及以上在 `0xB000`，更早的固件在
`0x1E00`。校准数据与每台设备一一对应，恢复其他电台的备份可能影响发射指标；
换固件不会清除它，所以升级前备份、出问题时恢复即可。

读完之后，页签下面会列出这个校准块里每个字段的名称、中文名、值和含义
（`js/calibration-fields.js`）：RSSI 的 S 表门限、电池电压表、VOX 门限、
话筒增益、晶振校准，以及 REG_48 的 AF 增益-2 / DAC 增益。AF 那两行还会
换算成 dB 并给出总增益——PA4 上的 LBJ/TDCS 采样幅度就是由它们决定的。
整块都是 `FF` 时会提示“未写入校准数据”，固件会退回内置默认值。

K1 的校准块物理上在 `0x010000`，固件通过 `eeprom_compat.c` 的
`_MK_MAPPING(0x010000, 0xB000, 0xB200)` 让主机按 `0xB000` 读写，所以同一个
页面和同一套字段偏移对 K1、K5V3 和 K5/K6 V1 都适用。

### LBJ 车次日志

点 **读取车次日志**，在浏览器弹窗里选中电台的串口。读完后页面上会出现两个下载链接：

| 下载 | 内容 |
| --- | --- |
| `lbj-log.csv` | 与 `lbj_log.py` 逐字节一致的 CSV（UTF-8 BOM + CRLF）；表头用中文 |
| `lbj-log.bin` | 原始 32 KiB，可直接喂给 `python tools/lbj_log.py --raw` 或离线分析 |

表格上方的输入框可按 **车次** 或 **车号** 筛选（纯前端过滤，不影响导出内容）。
**本页只读**，不提供清空日志的功能（要清空请用固件菜单里的 `LBJCLR`，或
`python tools/lbj_log.py --clear`）。

### 刷固件

1. 点 **选择固件**，从在线列表或本地文件里挑一个 `.bin`；
2. 电台按住 `PTT` 开机进入 DFU，然后点 **刷写**；
3. 页面等待 bootloader 广播（`0x0518`）、完成握手（`0x0530`），再按页写入
   （`0x0519`），最后重启电台。

固件列表来自项目归档站的 `archive/` 目录（GitHub Contents API，10 分钟缓存）；
也可以直接用本地文件。最低 bootloader 版本 `7.00.07`，低于此版本页面会拒绝刷写。
选好文件后，旁边的 **仅下载** 可以把这份固件存到本地，不连电台、不改格式。

中文固件有三个，字模来源不同，功能也不完全一样：

| 文件 | 字模来源 | 需要刷字库 |
|---|---|---|
| `LBJRADIO-cn.v5.6.10.bin` | 内嵌常用汉字 | 否 |
| `LBJRADIO-font.v5.6.10.bin` | 外部字库 | 是 |
| `LBJRADIODEV-cn.v5.6.11-dev.bin` | 内嵌常用汉字 | 否 |

`LBJRADIODEV-cn` 是 A/B 测试版，其余功能和界面与 `LBJRADIO-cn` 一致，只把
LBJ 和 TDCS 的取位换成 BK4819 自带的 FSK 引擎（K5 的做法，`REG_59=0x1060` /
`REG_58=0x3F03`），解码器、历史、日志和窗口都没有改动；KLW / TCC 仍然走
PA4 软件采样。对比两种前端时把它和 `LBJRADIO-cn.v5.6.10.bin` 各刷一遍，
其余设置保持不变即可。

`LBJRADIO-cn` 开箱即用，内嵌表以外的字留空；`LBJRADIO-font` 支持完整
GB2312、体积更小，但没刷字库时中文全部空白。字库刷写见「中文字体」一节。

`LBJRADIO-cn` 和 `LBJRADIO-font` 都带 **TDCS 表7 回执窗口**（菜单 `ACKMSG`）：
自动确认、手动签收、调车请求会和车次号校核报告排在同一个历史列表里，
显示签收地点距离和二维码。`LBJRADIO-cn` 为了腾出 flash 关掉了 `FULL WATCH`
（A/B + 两个监听信道），`LBJRADIO-font` 两个功能都在。

### K5/K6 V1 LBJ/TDCS 解码

V1 版 UV-K5/K6 的引导程序是旧的 `2.00.06` / `3.x`，上面的 DFU 流程要求
`7.00.07`，所以 V1 机器要用这个页面。它走 k5prog / uvmod 的旧协议
（`0x0518` / `0x0530` / `0x0519` / `0x051A`），只适用于 V1：

1. 关机，按住 `PTT` 开机进入刷机模式（手电筒亮、屏幕不亮）；
2. 用 K 头写频线连接，选 `archive/k5tdcs-v<版本>.bin` 或
   `archive/k5lbj-v<版本>.bin`，或本地文件；
3. 点 **刷写固件**，完成后关机重开；只想留一份镜像就点旁边的 **仅下载**。

固件上限 60 KiB（`0x0000–0xEFFF`）。页面会自动识别原始 `.bin` 和
uvmod/官方打包 `.bin`（打包文件先解包再写），引导程序 `4.x` / `7.x`
会被拒绝。`k5tdcs-*.bin` / `k5lbj-*.bin` 只在这个页面列出，不会出现在普通
「刷固件」和「多固件」列表里。

新发布的 K5 镜像以 packed 容器发布（`k5lbj-v1.0.7.bin` 起），旧版本仍是原始
镜像，两种都能直接刷；「仅下载」保存的就是选中的那个文件本身，不做格式转换。

刷机前可以先在本页 **校准文件备份** 读取 V1 的 512 字节校准数据；
V1 固定在 EEPROM `0x1E00–0x1FFF`（egzumer `SETTINGS_LoadCalibration`
读 `0x1EC0` / `0x1EC8` / `0x1F40`，k5prog 把 `0x1D00` 以后当校准区），
不要用 V3/K1 的 `0xB000`。

### 多固件

1. 点 **刷新插槽** 读取 4 个用户插槽（`0x0720`）；
2. 选择固件（在线列表或本地 `.bin`）、目标插槽和显示名称；
3. 点 **写入插槽**（`0x0722` 擦除 → `0x0724` 分块写入 → `0x0726` 校验）。

只写外部 flash，不会影响电台主固件。单个镜像上限 118 KiB。插槽里的固件开机时按住
`MENU` 选择；插槽行还提供 **擦除** 和 **重置配置**（`0x0728`）。

### 管理安装 APP

1. 点 **刷新应用** 读取应用槽（`0x0730`），页面会自动判断是 16 槽还是 48 槽固件；
2. 在版本下拉框里选一个 `.app`（来自归档站 `archive/apps/`，也可用本地文件）；
3. 选目标槽位，点 **安装 / 更新**（`0x0732` 擦除 → `0x0734` 分块写入 →
   `0x0736` 校验）。

已安装列表显示名称、应用版本、代码 / 资源大小和状态；支持逐槽 **删除** 与
**全部删除**。只写外部 flash，安装后在电台的 `F + 7` 菜单里启动。

## 记录格式

与 `tools/lbj_log.py`、`App/app/lbj_log.c` 完全一致（32 字节，小端）：

```
[0]      flags   b0..b6 = 车次/速度/公里标/车型/车号/线路/距离 有效；b7 = 线路按 12 位索引打包
[1..2]   车次前缀（ASCII）
[3..5]   车次数字 6 位 BCD（半字节 0xF = 缺）
[6..7]   速度 u16（0xFFFF = 未知）
[8..10]  公里标 u24（0.1 km，0xFFFFFF = 未知）
[11..12] 车型码 u16（0xFFFF = 未知）
[13..16] 车号 8 位 BCD（半字节 0xF = 缺）
[17..20] 线路 4 个 ASCII（拼音首字母，未打包时）；打包时与 [28..29] 组成 4×12 位 GB2312 索引
[21..22] 距离 i16（0.1 km，<0 = 未知）
[23]     低 2 位方向（0 = 未知，1 = 下行 DN，2 = 上行 UP）；高 6 位为接收时间高位
[24..25] sequence u16
[26..27] 接收时间低 16 位：< 0x10000 = 开机秒；>= 0x10000 = 本地分钟（2024-01-01 00:00 起）+ 0x10000
[28..29] 打包线路高位（旧记录为 0xFF）
[30]     CRC8（前 30 字节，初值 0x5A，多项式 0x31）
[31]     commit = 0xA5（最后写入，才算一条完整记录）
```

## 文件

```
index.html            UV Studio 外壳 + 八个视图
css/{core,studio,tools}.css   原样内置自 UV Studio（见下"来源"）
css/lbj-log.css       本页自己的少量样式（宽屏/窄屏表格、等宽数字、列表工具栏）
css/guide.css         使用说明页的步骤、表格和折叠分组样式
css/channel-editor.css 信道编辑页的表格、筛选栏和编辑弹窗样式
css/k5-tdcs.css       K5/K6 V1 页面红字警告、各页面适用范围提示
archive/fonts/        中文字库（16x16.fon / 8x8.fon）、刷写脚本 font_write.py、
                      图形界面 font_write_gui.py + 打包好的 LBRFontWriter.exe
js/studio-preferences.js      原样内置
js/studio-i18n.js             原样内置（data-i18n 机制）
js/studio-serial.js           原样内置（串口所有权仲裁）
js/ui.js              外壳接线：Console / 进度条 / 状态胶囊 / 主题 / hash 路由 / 确认框
js/serial.js          串口协议：连接 + 0x0514 + 0x0738/0x0739 + 校准 EEPROM / 插槽 / APP / DFU / V1 旧协议
js/lbj-log.js         纯模块：32 字节记录解析 + CRC8 + CSV（可选 Node CLI）
js/radio-format.js    纯模块：CRC32、FMB1 插槽头、FAP1 应用头、版本比较
js/channel-format.js  纯模块：MR 信道记录、属性字、频率/band、GB2312 名称编解码
js/catalog.js         纯模块：归档站目录（GitHub Contents API）+ 缓存 + 分组 + 下载
js/k5-firmware.js     纯模块：K5/K6 V1 原始/打包固件识别、解包、60 KiB 限制
js/calibration-fields.js 纯模块：校准块 512 字节逐字段解码 + 表格渲染（K1 / K5 共用）
js/app.js             LBJ 车次日志视图
js/view-flash.js      刷固件视图
js/view-k5tdcs.js     K5/K6 V1 LBJ/TDCS 解码视图（校准备份 + 旧协议刷写）
js/view-slots.js      多固件视图
js/view-apps.js       管理安装 APP 视图
js/view-calibration.js 校准备份 / 恢复视图
js/view-channels.js   信道编辑视图（MR 信道）
js/*.test.js          Node 自测（node --test）
locales/{zh,en}.js    内置自 UV Studio，并在结尾追加本页新增的键
```

没有内置 `viewer.css` 和上游的 `flash.js`：K5Viewer 屏幕、射频日志、Logo 等与本页无关。

## 来源（vendored）

内置资源取自 **UV Studio v2.0.0**，仓库 `armel/armel.github.io`，目录 `uvstudio/`：

| 本地文件 | 上游 | 版本参数 |
| --- | --- | --- |
| `css/core.css` | `css/core.css` | `?v=5` |
| `css/studio.css` | `css/studio.css` | `?v=26` |
| `css/tools.css` | `css/tools.css` | `?v=57` |
| `js/studio-preferences.js` | `js/studio-preferences.js` | `?v=2` |
| `js/studio-i18n.js` | `js/studio-i18n.js` | `?v=5` |
| `js/studio-serial.js` | `js/studio-serial.js` | `?v=2` |
| `locales/en.js` | `locales/en.js` | `?v=63` |
| `locales/zh.js` | `locales/zh.js` | `?v=63` |

上表这些都是**逐字节原样**的，只有两个 locale 在文件**结尾追加**了本页新增的键
（原来的键一个没改）。要跟着上游升级：重新下载同名文件，再把结尾的新键块拼回去即可。
`css/lbj-log.css` 是本页新加的，不来自上游。

不是原样内置、而是**改编**的上游文件：

| 本仓库 | 上游 | 版本参数 |
| --- | --- | --- |
| `js/serial.js` | `js/flash.js`（连接 / 0x0514 / 0x0738/0x0739 / 0x051B + 0x051D 校准 / 插槽 / APP / DFU） | `?v=84` |
| `js/ui.js` | `js/studio.js`（状态胶囊、路由）+ `js/studio-serial.js`（操作锁） | `?v=19` / `?v=2` |
| `js/view-calibration.js` | `js/flash.js`（校准备份 / 恢复流程） | `?v=84` |
| `js/view-flash.js` | `js/flash.js`（DFU 刷写流程） | `?v=84` |
| `js/view-slots.js` | `js/flash.js`（多固件插槽流程） | `?v=84` |
| `js/view-apps.js` | `js/flash.js` + `js/app-catalog.js`（应用槽流程） | `?v=84` / `?v=20` |
| `js/catalog.js` | `js/flash-catalog.js` + `js/app-catalog.js`（在线列表） | `?v=19` / `?v=20` |
| `js/lbj-log.js` + `js/lbj-log.test.js` | `js/rf-log.js` + `tests/rf-log.test.js`（UMD 模块 + node:test 写法） | `?v=4` |
| `js/serial.js` V1 部分 + `js/k5-firmware.js` | `sq5bpf/k5prog`（0x0519 页布局 / EEPROM 0x1E00 校准）+ `whosmatt/uvmod`（打包固件 CRC/XOR） | — |

## 在线固件 / APP 目录

固件列表来自本仓库的 `archive/`，APP 列表来自 `archive/apps/`，两者都通过 GitHub
Contents API 的 `main` 分支读取，因此不需要额外的清单文件：

- 发布新版本时，把 `<名称>.v<版本>.bin` / `.app` 提交到对应目录即可；
- 文件名里的版本号（如 `LBJRADIO.v5.5.0.bin`）用来分组和排序；
  `LBJRADIO-cn` 和 `LBJRADIO-font` 是两个独立分组，分别对应内嵌字库版和纯字库版；
- 列表缓存在 `localStorage` 10 分钟，过期后先用旧缓存、后台再刷新；
- 未认证的 GitHub API 每小时 60 次；触顶后页面会暂停请求，等 `x-ratelimit-reset`
  之后自动恢复，同时继续使用缓存；
- 下载直连 GitHub Pages 上的静态文件（`archive/...`），不经过 API；
- 没有网络或 API 不可用时，各工具页仍可选择本地文件。

## 自测

```sh
node --test js/lbj-log.test.js js/catalog.test.js js/radio-format.test.js js/calibration.test.js js/calibration-fields.test.js js/channel-format.test.js js/k5-firmware.test.js js/k5-flash.test.js
node --check js/serial.js
node --check js/channel-format.js
node --check js/view-channels.js
node --check js/k5-firmware.js
node --check js/view-k5tdcs.js
```

覆盖：CRC8 固件向量、几何常量、全字段解析、方向三态、缺字段哨兵、未知车型码、
未知距离、CRC 失败、commit 未写、整块扫描与空槽/坏记录计数、CSV（BOM/表头/CRLF/排序/引号）；
以及 CRC32、FMB1 / FAP1 头的构造与解析、版本比较、文件名分组与筛选；K5/K6 V1 的
CRC16/XMODEM、打包/原始固件识别、60 KiB 限制、0x0519 页布局与末页补零。

也可以用 CLI 把一份已 dump 的镜像直接转成 CSV，用来和 Python 版逐字节对比：

```sh
node js/lbj-log.js zone.bin -o js.csv
python tools/lbj_log.py --raw zone.bin -o py.csv
cmp js.csv py.csv            # 应完全一致（中文表头用 --chinese）
```

## 真机验证

需要在电台 + 连接线（读取车次日志用 K 头写频线）上手动点一次（本页无法在无硬件环境里自动化验证）。建议：

1. 固件菜单里打开 `LBJLOG`，等解到几列车；
2. 打开本页 → 读取车次日志 → 表格里应出现这些车次；
3. 导出 CSV，与 `python tools/lbj_log.py --port COMx -o py.csv` 的结果对比应完全一致。
4. 多固件：写入一个插槽 → 刷新应显示「有效」→ 开机按住 `MENU` 应能启动它。
5. APP：装一个 `.app` → 列表里应出现名称和版本 → 电台 `F + 7` 菜单应能启动。
6. 刷固件：DFU 刷写后电台应正常重启，版本号与所选文件一致。
7. 校准备份：备份得到 512 字节的 `calibration.dat` → 原样恢复 → 电台重启后收发应正常。
8. K5/K6 V1：按住 `PTT` 开机进刷机模式，页面应识别到 `2.x` / `3.x` 引导程序；刷入 `k5tdcs-v1.0.3.bin` 后关机重开应正常。校准备份应读 `0x1E00` 的 512 字节，而不是 V3/K1 的 `0xB000`。

---

*LBJ Log is a small companion page for this firmware repo. Its look, page layout
and serial connection deliberately follow UV Studio (armel/armel.github.io) so it
behaves like a familiar UV Studio tab; the LBJ zone walk, the slot / app managers
and the record parser are new. Vendored UV Studio assets are kept verbatim and
stay under their original licence.*
