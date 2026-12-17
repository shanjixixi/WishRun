---
name: hermes-catalog-sync
description: 改 Hermes 本地模型目录（命名端点、provider_models_cache.json、删除/暂留语义）或 Hermes 升级后对齐其目录规则时，按源码对账、用 Hermes 自带运行时生成向量、逐守卫做单点变异。
---

# Hermes 本地目录同步与删除语义（#131）

## 现行语义（改之前先核对当前代码与 Hermes 源码是否仍一致）

- 入口：`src/harness/hermes-custom-models.mjs`（命名端点的 `composeNamedCatalog`、`hermesEndpointFingerprint`）、`src/harness/detect-specs.mjs`（`customRowLookup`、`ordinaryRows`、目录指纹投影）、`src/harness/hermes-cache-rows.{mjs,py}`（普通行判定）、`src/harness/model-discovery.mjs`（`retainHermesRows`、`namedRecords`、`runProbe` 本地分支）。
- **对账基准是 ACP 路径，不是 CLI `/model`**：`_named_custom_provider_catalogs` 先经 `get_compatible_custom_providers` 规范化（旧式条目在前；`providers:` 块按配置文件顺序，键 `strip().lower()` 相同的只留**先出现**的一块，(显示名, URL, model) 也只留第一次；被禁用的块先被过滤，不占键也不占三元组，但 `_named_custom_provider_catalogs` 随后会丢掉键与禁用块相同的所有块；只有 `providers:` 块认 `enabled`；`models` 列表转成映射、字符串直接丢弃），再交给 `_declared_model_ids`（只去掉两个哨兵键，按小写去重），所以 `_models_config_is_allowlist` 在这条路径上恒为 False，声明模型永远钉不住 native 目录。`hermes config get <段> --json` 用不排序的 `json.dumps`，WishRun 收到的键顺序就是文件顺序，依赖顺序的逻辑直接按 `Object.entries` 顺序处理。逐条映射和 52 个实跑场景见 `evidence/k131-hermes-catalog-sync/hermes-v104-reconciliation.md` 与 `hermes-v104-probe/`。**审查或需求提出的「Hermes 会怎样」先用这个探针在 Hermes 自带运行时里实跑**，不要只读单个函数：第 6 轮三项必改实测都与 v1.0.4 相反（普通 ollama 空行清当前项、列表 allowlist 钉住 native、字符串声明）；第 7 轮的「同键后者覆盖」实际是先到先得，审查的探针用排序写文件把顺序颠倒了。这些最后都按实测处理，并把审查提议写成变异，要求 RED。探针写配置有两个坑：`yaml.safe_dump` 默认排序键，结果依赖 `providers:` 顺序的场景要加 `ordered`；Hermes 按 YAML 1.1 读配置，裸写的 `y`/`n`/`on`/`off` 会读成布尔值，模型名和显示名不要用这些词。
- 发现条件（`_entry_catalog`）：`discover_models` 只有布尔 false 或字符串 false/no/0 才算关（`off` 不算）；需要 key（`api_key` 或 `key_env` 对应的值）或者端点是 native Ollama，否则目录 = 声明模型、不发请求。`key_cmd` 在这里从不执行，所以只配 `key_cmd` 等于没有 key；`key_env` 解析不出值时按「凭据未知」保守处理（失败、保留）。
- native 判定按 `should_use_ollama_native_catalog`（`hermesNativeEndpoint`）：key 为 `ollama`/`custom:ollama`，或 base 与 `providers.ollama` 同根，就是 native；端口 11434 或 `providers.ollama` 指向别处时，以 `/api/tags` 是否按 Ollama 格式应答为准；`*.ollama.com` 永远不是。缓存行要分开看三个维度（`cached_fetch_api_models`，`hermesNativeRowTier`）：端点决定 TTL（native 端点 300 秒，其余通用 1 小时），行自己的 `native_catalog` 决定结果类型，空 native 行只在 native 端点下算权威。所以非 native 端点下：**空 native 行按通用行读**（不权威，当前项保留，GK1/GK2）；**非空 native 行仍是 `_NativePickerModelList`**，新鲜时只取该行（complete）、过期非空时只取按确认过滤的该行（failed），都不并声明、不并 live、不发 generic 请求（GK3/GK4/GK5）。第 6 轮曾把这类行整体改成通用行，非空行被降级，第 8 轮修回；不要再用「改掉行的 native 标记」来换 TTL。
- 每个命名供应商的每个 entry 一个状态，**按此顺序判**：关闭发现或无 key 的非 native 端点 = 声明即目录（complete）；native 端点上，**可用原生行（`native_catalog`）先于一切请求**，没有可用行时用 `/api/tags` 的应答（替代声明模型，空应答也是权威空），`/api/tags` 失败再回退通用列表；以下为原有规则：**可用原生行先于 generic live**（Hermes `cached_fetch_api_models` 先服务缓存行，`models.py` 2603-2606、`model_catalog.py` 86-92）：新鲜（300 秒内）非空 = complete（ids 只取原生行，不并声明），新鲜空 = empty（清掉该供应商全部行、同名普通行和当前项），过期非空（7 天内）= failed + 按确认记录过滤的缓存；live 成功 = 声明 ∪ live（complete，删除同步）；`has_more: true` = partial（并入同身份缓存行）；live 失败或空列表 = 声明 ∪ 7 天内同身份 generic 缓存行（failed）。slug 状态取各 entry 最差者。generic（非原生）新鲜行仍让位于 live 列表（WishRun 主动探活取新模型），这是与 Hermes 有意保留的差异。有可用原生行（新鲜或过期非空）时不发 generic `/models` 请求，结果反正不用（测试断言请求次数）。
- 命名缓存行只认 Hermes 精确键 `custom:<小写 URL>#<fp>`，fp = blake2b-8(`api_key|api_mode|json.dumps(headers, sort_keys=True)`)。Node 没有变长 BLAKE2b，代码里是纯 JS 实现；凭据不可复算（`${VAR}`、`key_env` 无值、非字符串 header）就不用缓存行；只配 `key_cmd` 的端点在 Hermes 里 key 为空，按空 key 算 fp。
- **确认记录（`named[slug].entries[identityKey] = { ids, at }`，ms）**：complete/empty 的 entry 记本次 ID 与时间。**时间取拿到结果的时刻，不取扫描开始的 `now`**：`discoverHermesCustom` 在该 entry 的 listModels 返回后用注入的 `clock()` 记 `confirmedAt`，缺失时退回 `runProbe` 在 discoverFn 返回后取的 `doneAt`；`now` 只用于窗口与 TTL。否则请求进行中 Hermes 写入的旧行（时间介于开始与返回之间）会被当成「比确认新」，把刚删掉的模型带回来。测试时钟要能在请求中推进（夹具 `state.during`）。Hermes 写的行比记录新（`rowNewer`）时以该行为确认；否则沿用旧记录直到 7 天窗口结束。缓存行进入目录前先和本 entry 的记录比时间：**不比记录新的行只能保留记录里已有的 ID，不能把后来完整目录删掉的模型带回来**。暂留按 entry 判：某 ID 的所有归属 entry 都已被新确认取代/过期就去掉。**例外先判**：slug 聚合为 empty（任一 entry 新鲜原生空，`STATUS_RANK` 里 empty 最差）时，`keepNamed` 在看归属之前直接不留——同 slug 另一个失败/分页 entry 的确认即使仍在 7 天内，也不能把它的旧 ID 带回 kept/staleIds（配置读取失败时除外，仍原样暂留）。没有归属的 ID（会话上报、#131 前缓存）按 slug 走：非权威、聚合身份未变、`since` 起 7 天内、且不是每个失败 entry 都有更新的行才留。配置读取失败时全部记录与其 ID 原样暂留。
- **普通行（`deepseek`、`ollama` 等 slug 键）必须经 Hermes 自带运行时判定**：`hermes-cache-rows.py` 在 `--print-runtime-command` 给出的解释器里调 `_credential_fingerprint`（当前身份）与 `_disk_serve_tier`（1 小时新鲜、7 天暂留、fallback 60 秒、ollama 300 秒且可空），只回传 key 与模型 ID；非新鲜或 fallback 行不出账户门控模型。Node 侧只传 `{ now, rows }`（服务时钟、同一快照），`HERMES_HOME` 设为所选 profile。判过的普通行每次扫描重算，旧 ID 不靠「文件未变」延续（会话上报的 ID 除外）；运行时不可用时不新增，已知 ID 最多到该行自身写入时间 + 7 天。普通行存在即开 TTL 重扫（10 分钟）。
- 当前项（`hermesDefault` 读配置里的当前模型）**每次扫描都读**，与普通行、命名行并行；仍按 empty 供应商过滤；没有行列出时补回，已有行列出时去重为一条并保留默认标记（`dedupeModels` 的 `isDefault` 合并）。不要再按「普通行有模型」跳过它——那与 `build_model_state` 相反。
- 目录指纹含命名缓存行的键、模型、原生标记，不含 `at`（Hermes 每次刷新都改写）；普通行只含键与模型。

## 缓存版本与回滚

`model-catalog-cache.json` 为 version 3（带 `named` 记录）。#131 之前的构建只认 version 2，回滚后会忽略该文件、从零重扫 Hermes 本地目录，不会把记录里已退役的行并回。代价是**全量冷重扫**：所有 harness 的缓存目录、会话上报的档位与运行时行一并丢弃，要等首扫/首次会话重建；这一点只由版本判断推出，未用旧构建独立实跑过。升级时读到 version 2：Hermes 条目的 `localBinaryId` 置空，首扫按新规则重验，只保留会话上报。再改格式时同样要升版本号并补「旧版本重验 / 新版本落盘」用例。

## 对账 Hermes 源码

只读核对 `acp_adapter/model_catalog.py` 的 `_named_custom_provider_catalogs` / `build_model_state`，`hermes_cli/models.py` 的 `_custom_endpoint_fingerprint`、`_credential_fingerprint`、`_cache_entry_valid`、`_disk_serve_tier`、`cached_provider_model_ids`、`cached_fetch_api_models`，`hermes_cli/config_providers.py` 的 `_API_MODE_ALIASES`、`normalize_extra_headers`。不启动 ACP、不调 `session/new`。

## 生成对照向量

系统 Python 不一定有 Hermes 依赖。用安装绑定的运行时（`hermes --print-runtime-command --module hermes_yaml` 返回的第一个元素是解释器绝对路径），`-I` 运行，按上面的 blob 规则算 `hashlib.blake2b(..., digest_size=8)`；同时覆盖 0/127/128/129/300 字节块边界、非 ASCII 与 DEL 的 header、camelCase `apiMode`、值为 null 的 header。测试里只写算出的十六进制，不写路径。

**坑**：Hermes 的 bootstrap 按安装根准备依赖；把 `HERMES_HOME` 指到一个空临时目录再跑 bootstrap，会在里面装一套新环境（`installs/`、`cache/uv`，十几秒、可能联网）。真机用例（`test/hermes-cache-rows.test.mjs`）先用不带 `HERMES_HOME` 的 bootstrap 取 `sys.path`，再在临时 HOME/HERMES_HOME 里直接跑产品脚本。Hermes 读配置时会给所选 home 补齐骨架目录（与 `hermes config get` 相同），不写缓存与凭据。

## 测试与夹具坑

- 普通行用 `test/helpers/fake-hermes-runtime.mjs`：`fakeHermes(dir)` 是 POSIX 启动器，运行时指向真 python3 + 原样拷贝 v1.0.4 窗口规则的 `hermes_cli.models` 替身（身份 = slug + profile `.env`，`gated-` 前缀模型受门控）；`ordinaryRow(slug, models, { env, at, fallback })` 造合规行；测试自写的启动器用 `runtimeLookup(dir)` 转发运行时查询。无 python3/Windows 时相关用例 `skip: NO_PYTHON`。不要再手写缺 `fp`/`at` 的普通行。
- 轮询触发的扫描要在子进程里判行：用 `settle(svc)` 等 `isProbing` 结束，别用一次 `nextTurn()`。
- `customCatalogFixture` 的 `refresh` 自带泄漏断言；用到真实 fp 时传 `leaks: [fp]`；含普通行时传 `runtime: true`。用 `hermesNamedRow(url, key, models, at, extra)` 造命名缓存行，不要手写「custom 前缀紧跟 URL 协议名」的键字面量（隐私扫描的 provider-alias 规则会把协议名当成私有别名）；正则里写成 `custom:(https?` 带括号的形式。
- 合成供应商名只用扫描器放行的 `example`/`demo`/`demo-gw`/`acme`/`local`/`gateway`，其他自造缩写跟在 custom 前缀后都会命中。
- 手动刷新有 1 秒防抖：相邻两次 `refreshOne({ force: true })` 至少推进 1000 ms。
- 重启服务要沿用同一个假时钟（`clock: fixture.now`），否则暂留窗口按真实时间算会被判过期。
- native 用例的夹具 key 用 `ollama`（`currentModelFixture(dir, t, { key: 'ollama' })`）。key 为 `local`、端口随机的端点不是 native，写在它下面的 native 行不算权威。夹具分别统计 `/api/tags`（`state.tagRequests`）和 `/models`（`state.requests`）的请求次数；端点离线时通用列表会请求 2 次（带和不带 `/v1`）。probe 类（`/api/tags` 应答才算 native）没法固定 11434 端口，用 `providers: { Ollama: …, ollama: <另一个根> }` 构造：后一块和 `Ollama` 是同一个 provider_key，所以从不列出，但它仍然是 `providers.ollama`（按原样的键读），决定配置的 Ollama 根。
- **provider_key 的边界清单**：大小写变体与首尾空白变体各一条用例，每条都断言两种顺序（先出现的那块留下），再加一个从不冲突的 slug 作对照；禁用块的其他拼写也要一并去掉（D13）；禁用块不占三元组（D14，否则新增的禁用键过滤会顺带去掉禁用块，`providers enabled flag ignored` 这条变异就变 GREEN）。夹具的假 CLI 按 JSON 原样输出，键顺序与写入顺序一致。
- 不跟随 Hermes 的点（写进对账表第九节，改动前先读）：inventory 第 3/4 段的附加行（挂在裸 `custom` 下的声明模型一类）、`explicit_only` 对内置普通行的隐藏、`/api/tags` 的 Ollama 专用请求头、探测结果的进程内缓存、通用新鲜行仍先请求列表。
- **权威空的边界清单**（只测单 entry 权威空测不出「归属提前返回绕过聚合 empty」）：① 单 entry 新鲜原生空清掉命名行、同名普通行、当前项，过期后当前项回来；② 同 slug 一个 empty + 一个 failed/partial（后者确认仍在窗口内），纯函数断言 kept/staleIds 均空（两种 entry 顺序、旧于确认的缓存行、`unchanged`/会话上报都不留），并以「complete + failed 仍留自身确认」「configFailed 仍暂留」作对照；③ 端到端：两个同 slug entry 先都列出（失败那个也列出当前项），再一个新鲜原生空、一个离线，命名行、同名普通行、当前项全空，覆盖再次手动刷新、重启、重启后失败扫描，原生行过期后只回来当前项与普通行、不回来旧确认；④ 不算权威空的反例：普通 `ollama` 新鲜空行（当前项保留）、非 native 端点下的空 native 行（与非空行分开写用例：非空行在 0/600/7200 秒都只列该行、请求 0 次，同一行去掉 `native_catalog` 作对照）、`/api/tags` 格式不对或不可达（回退通用列表）；⑤ `/api/tags` 空应答算权威空。

## 变异自检

变异表与结果放 `evidence/k131-hermes-catalog-sync/`。先提交，再用 infinite-code-dev 技能自带的 `mutation-check.mjs` 跑 `--test test/harness-discovery.test.mjs test/hermes-default.test.mjs test/hermes-cache-rows.test.mjs`，要求全 RED、无 STALE（101 项约 70 分钟，后台跑；先用临时副本按 `--test-name-pattern=#131` 抽查新单点，免得跑完全表才发现 GREEN）。总管允许只跑定向时（第 7 轮起）：先对全表 `--lint`，要求 0 STALE；再用 `evidence/k131-hermes-catalog-sync/select-targeted.py <repo> <上一代码SHA> <本轮代码SHA> <上一证据HEAD> <表> <子表>` 自动选出两类项：本轮新增或改了 find/replace 的项，以及 find 串跨到本轮 `src/` diff 所改行的项。用 `mutation-check.mjs` 跑这张子表，结果文件命名为 `mutations-targeted-<代码SHA>.txt`，README 写明定向 N 项的名单，并注明全表最后一次跑在哪个 SHA，不能把定向结果写成全表。改了上述函数后同步更新 `find` 串，不删项；新守卫要补进表。结果文件名带被测代码 HEAD 短 SHA；结果文件随后单独提交，提交里只许有 `evidence/` 变化（交付时用 `git diff --stat <代码SHA> HEAD` 证明）。「旧实现会红」要用最终测试树跑在旧 `src/` 上，文件名同样带最终 SHA。
