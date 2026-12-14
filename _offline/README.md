# 离线网页版（RAIL TNC）

线上不再发布这个页面（侧栏入口已删除，`tnc/` 也搬到了这里）。唯一的分发物是
`archive/RAILTNC-offline-v<ver>.zip`，从「LBJ固件伴侣APP」页面下载，解压后双击
`index.html` 就能用，不需要本地服务器。

`_offline/` 以下划线开头，GitHub Pages 的 Jekyll 构建不会把它发到线上，
所以 `https://lbj.xanyi.eu.org/_offline/railtnc/index.html` 应该是 404。

## 重打包

```powershell
python _offline/build_zip.py --proxy socks5h://127.0.0.1:10810
```

- 版本号来自 `_offline/version.txt`，也可以 `--version 1.1.0` 临时覆盖；文件名必须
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
