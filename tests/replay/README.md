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

## 跨皮肤补查

默认构建在线解析。只有官方双清单的普通英雄单选，才会记住最近一次完整核实的候选范围。相同声明和缺口可复用这次核验，目标仍由当前选择签发。同一标签页刷新后还需要原页留下的独立摘要，并从当前容器重新核实全部副本。无摘要、来源或声明变化、存储不可用时重新全查。交付从原件读取。回放用例将同标签页与新标签页分开，关心换肤和直存时同时检查 Range 和逻辑读取。

单独运行 `npm run test:supplement` 可验证本地证据。除 `LAU_RESOURCES` 和 `LAU_REPLAY` 外，设置 `LAU_PROOF` 指向已完整独立核对的 supplement-v1 原始 JSON，`LAU_TRIAL_DIR` 指向仓内现有的任务临时目录。测试只接受 [supplement.test.mjs](supplement.test.mjs) 固定的文件摘要，每次新建一个 trial- 子目录装配试验构建。仅限 16.24 表中这对清单、zh_CN 普通厄加特 23 号的 7 个补查 ID。先从真实声明和事件求出缺口，再逐份验证 21 个候选和实际交付。

浏览器复核时，在独立回环站点装配试验构建和同版资源，将同一份文件原样映射为同源 `/lau-supplement.json`，带准确的 Content-Length。记录该文件的读取和校验开销。证据未命中时核实完整补查，切勿把试验产物放入默认包或发布站点。`npm run check`、`npm run test:media` 和 `npm run package` 都不启用该入口。

## 复算共同样本

两条实样命令各用一个新的 `LAU_TRACE`。命令成功后，分别用默认的 `dist/backend.js` 和日志中“试验构建”目录下的 `backend.js` 复算。最后一项填写实际被测的完整提交号。脚本会核对模块摘要、清单和配音，从轨迹逐行计算关系和原件摘要，再与共同样本比对。输出的 `revision` 和 `input_sha256` 来自样本文件，`run_revision` 标明本次任务。

```sh
node tests/replay/report.mjs <media-cases.json> <单次完整轨迹.jsonl> <backend.js> <任务修订> <被测提交>
```

[读取上限](costs.mjs) 只适用于表中的录制输入和测试中的操作顺序。整片按清单对逻辑读取和预取重新规划并去重，包含命中缓存的部分。实际传输另计 Range 数和字节。[改件与故障对照](stability.mjs) 在 Worker 返回时改变内存副本或注入读取错误。试听同时核对送入解码器的原件摘要和输出的 PCM。
