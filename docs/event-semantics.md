# 事件分类与关联对象

[功能对照 B19、B20](features.md#b-对象与声音检索) · [共享内核协议](../../../Python/lol-event-semantics/core/README.md) · [切换基线](../../../Python/lol-event-semantics/docs/LAU_BASELINE.md)

浏览器后端锁定 [lol-audio-event-semantics-web 0.1.0](https://www.npmjs.com/package/lol-audio-event-semantics-web/v/0.1.0)，共享 Rust 内核 0.1.0、协议 1。LAU 本机端从 `06cc2e7` 起使用同版 Python 绑定。工作台仍使用 API 1.0 和 LAU 资源格式 1。基础分类离线工作，当前未接入可选的详细解释包。

## 从一条事件看分工

以 `Play_vo_AkaliSkin102_FirstEncounter3DEvelynnSkin65` 为例。

1. **识别动作。** 根据事件名、原始分类和当前英雄 Akali，识别出 `first_encounter`，提取候选 `EvelynnSkin65`。这里可以共用纯文本规则。
2. **确认关联对象。** 主体是阿卡丽 102，互动对象是伊芙琳 65。后端用当前版本的英雄和皮肤资料核实候选，在这份国服客户端中得到“K/DA 生来惹火 伊芙琳”。不能仅凭数字推断本地名称。
3. **展示与检索。** 工作台用标签、资料语言和已确认对象生成标题、检索词与筛选项。两个后端都能复用这一层。
4. **保留播放关系。** `subjects` 表示提到了谁，`targets` 表示事件关联的媒体 ID 和来源。即使找不到伊芙琳的资料，仍应能按事件原名找到原有音频。语义判断不改写播放关系。

## 调用和回退

1. [媒体目录](../src/game/listing.ts)在返回位置前检查预加载片段。工作台可用 `media({ ...scope, with_events: true }, ctx)` 一次取齐，或先取媒体，再按原范围请求 `extensions.relations(scope, ctx)`。后者复用同一目录的事件图，返回相同的 `stamp`。对象、皮肤、语言或目录变更时旧请求失效。
2. [事件图](../src/game/events.ts)按原始分类、完整 bank 声明、原名和哈希去重。多皮肤先按整份 BIN 音频声明分组，各组只解析本组的事件库和位置。保留无媒体行、控制动作和缺失引用。事件、诊断和全部目标都一致时才合并声明皮肤。经典模式用自身别名定位 BIN，以核实过的普通英雄别名做[语义分类](../src/game/semantics.ts)。首次需要时加载随包的 `core.wasm`。复用解析实例，不在实例里存客户端名单。
3. `parseMany` 接收完整原名、BIN 分类和英雄内部名或地图范围。使用分类槽位 `slot`，不从技能检索证据 `marker` 补值。空细节和空槽位省略。若 `excluded === 'tft'`，整行保留原 Web 技能或音乐标记及分组。这个范围与本机端专有的云顶分类仍有区别。加载或初判失败时保留原有标记和警告，加载失败可在下一次读新目录时重试。
4. 对非空的完整 `target` 去重，连同本版名单交给 `resolveTargets`。多对象保留顺序。系列、地区和野怪用稳定键。英雄及指定主款由[本来源资料](../src/game/names.ts)确认，按编号、父级和可用的内容标识核对译名。皮肤缺失、只有炫彩或归属冲突时不改猜其他款式。仅当 `other` 确认关联英雄时提升为 `dialogue` 并重算分组。
5. [工作台](../../lol-audio-unpack-workbench/src/find/catalog.ts)组合标题、筛选和检索词，保留原名查看、复制和检索。音乐事件实际只关联 SFX 时由工作台处理 `music_sfx`。本机[离线检索](../../../Python/lol-audio-unpack/lol_audio_unpack/web/library_search.py)和[导出命名](../../../Python/lol-audio-unpack/lol_audio_unpack/app/layout.py)继续分别使用容器、语言、首选事件和来源证据。浏览器单条下载保留媒体编号文件名。

## 升级时如何验证

先保留旧包和旧构建，关闭详细增强。用同一来源、范围和资料版本逐行比较原名、分类、哈希、标签、分组、细节、槽位和完整关联对象。单独核对事件顺序、重数、播放目标、诊断和片段。排除行按旧宿主行为核对。新增命中不能抵消已有正确结果丢失，差异未解释时保留旧路径。

以下样本来自国服 `16.24.8476386`、`zh_CN`，以 LAU `c7a04b9` 为原始参照。切换后的 LAU `06cc2e7` 和 Web 本地构建均已复核。

| 事件原名 | 分组 / 标签 / 细节 | 关联对象 |
| --- | --- | --- |
| `Play_sfx_Yasuo_YasuoBasicAttack2_OnCast` | `combat / attack / basic_attack` | — |
| `Play_vo_Yasuo_FirstEncounter3DMasterYi` | `interaction / first_encounter` | 英雄 · 易 |
| `Play_vo_Yasuo_Kill3DYone` | `combat / kill` | 英雄 · 永恩 |
| `Play_vo_Yasuo_Move2DFirstEnemyYone` | `action / movement / first_move_enemy` | 英雄 · 永恩 |
| `Play_vo_AkaliSkin102_FirstEncounter3DEvelynnSkin65` | `interaction / first_encounter` | 指定皮肤 · K/DA 生来惹火 伊芙琳 |
| `Play_mus_map11_location_baron` | `scene / music` | — |
| `Play_sfx_DoomBots_Gameplay_HUD_timer_complete` | `ui_alerts / interface` | — |
| `Play_item_3073_buffactivate` | `gameplay / item` | — |

还要核查艾克 `Play_vo_Ekko_EkkoVOCaitlyn_OnBuffCast` 的对话校正、多英雄顺序、未知对象、错误编号、名单缺失和内核不可用。工作台用“初遇 易”“击杀 永恩”“初遇 伊芙琳65”、完整原名和媒体 ID 复查，切换语言后确认相同来源。抽样试听并比较下载内容，分别记录读取、解码和浏览器交付范围。

## 2026-12-23 对照结果

| 常规英雄归档 | 声明行 | 原 Web 非 other 全保留 | 从 other 新归类 | 确认了关联对象 | 其中指定主款 | 其中多英雄 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 16.22.8348910 en_US | 101,534 | 36,791 | 47,979 | 8,188 | 1,610 | 17 |
| 16.24.8476386 zh_CN | 102,006 | 37,056 | 48,134 | 8,212 | 1,614 | 17 |

归档按英雄分批送入本仓适配器，用对应安装的真实资料确认对象。两版各有 4 行在确认英雄后升为对话，计入新增分类。原 LAU、接入共享包后的 LAU 和 Web 在这些声明的最终字段及关联对象上无差异。归档保留无媒体行，未对每一行读取声音。

完整目录另用两版亚索原皮、阿卡丽 102、艾克原皮、公共资源及地图 11、12、22、30、453 核对。18 组共 69,575 条事件和 114,282 个媒体位置。32,387 条 TFT 排除行沿用旧 Web 分类，其余 37,188 条与本机分类和对象一致。合并与分步请求结果相同，旧 Web 位置、片段、播放关系、状态及顺序均保留。真实检索和交付范围见[功能表](features.md#真实客户端对照)。
