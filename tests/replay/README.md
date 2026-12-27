# 浏览器后端的实样回放

日常在仓库根目录运行 `npm run check`。类型检查通过后自动运行 `npm test`，构建和打包也经过这一步。离线测试从后端的媒体、经典查询和详情接口、`Listing.open` 及共享读取代码进入，使用缩减的名单、声明与容器记录，不验证游戏文件格式。修改媒体查询、清单读取、派生目录或导出逻辑时，可另用 `npm run test:media` 构建当前后端、实际运行 Worker 和 WASM 并逐件核实下载内容。

## 外部输入

实样命令只做本地回放。材料不随仓库分发。用环境变量指定以下只读输入，缺少所选场景的材料会报错。

- `LAU_RESOURCES` 指向配套的完整 `lau-resources-v1.json`。旧库对照要求 SHA-256 为 `ab7002cde3c4930be04e16469d9b7d935b78b745d6e9b89d9a73d72fe6a13f12`，以免换资源导致旧库自然失效。
- `LAU_REPLAY` 指向同一层存放下表清单、对应分片、旧目录和删件副本的目录。清单命名为 `<ID>.manifest`，分片命名为 `<大写十六进制 Bundle ID>.bundle_<起点>-<终点>`。内容为原始 Range 响应体，偏移是十进制字节，两端均包含。允许拼接相邻区间，不能用解压后的 WAD 代替。
- `LAU_GAME` 指向 16.22.8348910 en_US 的 `Game` 目录。娑娜用例读取版本文件、英雄主包、配音包和同级 `Plugins/rcp-be-lol-game-data` 下的 `default-assets.wad`、`default-assets2.wad`。

| 版本 | GAME | LCU | zh_CN 场景 |
| --- | --- | --- | --- |
| 16.24 | 71598DE0893FA296 | 02E01938AE89B069 | 厄加特、卡莎、亚索、地图 11 和 22 |
| 10.11 | 0B0F3C271A92C902 | B7BB62282C6C68D2 | 亚索原皮 |

`legacy.json` 是旧版在同一组 16.24 双清单与资源下写出的 IndexedDB `lau-cdn-resources/listing` 两条记录。按卡莎 26、厄加特 23 排列，保留记录字段，二进制 `content` 用 Base64 表示。回放先核对摘要和旧错误，再把写入时间移到有效期内。测试不执行旧版代码。

`control.wad` 是娑娜 06 的 `Sona.en_US.wad.client` 对照副本，只从对应 WPK 移除 1065024544 并更新索引、长度及校验。原件和副本的摘要均在 [inputs.mjs](inputs.mjs) 中核实。不要修改游戏安装。

## 读取结果

先核对按每个适用皮肤展开的原始事件、哈希及目标来源，保留重复关系。再按交付计划解包，核每一件的 ID、来源、长度和 SHA-256。预期见 [media.mjs](media.mjs)。同版双清单查询包含事件，不含大厅。目录对照由同版 GAME 提供字节。

`cold.open` 包含双清单、打开来源和英雄详情，`cold.23` 是随后第一次媒体查询，`cold.total` 合计两段。每个测试使用独立的内存 IndexedDB，测试内重开会保留该库并新建后端。日志分别给出清单响应体字节、Range 次数与响应体字节、逻辑读取次数与字节、预取次数和本地毫秒数。预取不重复计入逻辑读取。用 `LAU_TRACE` 可指定一个可写的 JSONL 文件追加原始轨迹和比对表。请为不同运行选择不同文件。

已有当前构建且只核对冷查时，可运行 `node --test --test-name-pattern="空库厄加特" tests/replay/backend.test.mjs`。报告时注明筛选范围。测试捕获的是下载 Blob 和送给 Web Audio 的 PCM。浏览器站点存储、系统权限、在线耗时、实际出声及写盘需另验。
