# 混合模型 / Model crew

在**一场对话**里用一组已添加的模型：你勾选参与者和各自的思考档位，**主回答模型**（按优先级胜出的已勾选模型）执行本会话的每次请求，并把适合的子任务交给名单里的其他模型。主会话始终只跑在一个真实模型上——混用靠委派，不是逐请求路由器。

> 运行时验证版本：DSH NEXT 2.0.26-next / DSH 0.2.3-alpha.4。本插件不写 `engines.dsh` 门禁（避免旧 0.2.x 被拒）。

## 最省心的用法

1. 在输入框旁边点大按钮「**让两个模型一起帮忙**」，点一次就好。它会自动选好两个模型，并把这场对话切换成多模型一起回答，不用进模型菜单。开启后按钮会变成「**已开启：两个模型一起帮忙**」。
2. 如果已经开了但还没选模型，按钮会变成「**一键选好模型**」，再点一下就行。
3. 直接发消息就行。想换模型，再进模型菜单点一下模型加入或移出；想重新开始，点两次「**全部清空**」。

不用管「想得多仔细」滑条，也不用自己去配「模型路由」。面板里的字和按钮都加大了，现在谁在回答会写在一眼能看到的地方。如果还没选「混合模型」，模型菜单最下面会有一行提示：先点输入框旁边的大按钮；没看到按钮时再点上面的「模型」→「混合模型」。

### 输入框旁边的一键开启

`conversation.input.right` 槽位（`order: 60`，id `model-crew-quick-start`）提供「让两个模型一起帮忙」按钮。点击时：

1. 如果当前名单里**能用**的模型少于 2 个，就把推荐模型补进去，直到有 2 个能用；已有的模型不删（与模型菜单里的「一键帮我选好」同一套推荐逻辑）；
2. 等名单写完，再通过客户端 `modelDirectories` 服务把当前会话切到 `model-crew/mixed`；
3. 两个都完成后显示「已开启：两个模型一起帮忙」；失败时显示「没有开启成功，请再试一次」，详细原因放在提示文字里。正在回答时会提示「现在正在回答。等回答完，再点一次」。

这个按钮只在普通会话显示；子代理会话不显示。按钮自己会挂载样式，不需要先打开模型菜单。设置正在加载或只读时按钮会禁用并显示原因，不会误写。`modelDirectories` 通过可选的 `ctx.get` 懒解析，不存在时按钮仍会显示，但点击后会提示「这场对话现在不能换模型」，不会影响插件其它部分。

## 怎么用

1. 打开输入框的**模型下拉**，在「**混合模型**」分组里选同名的「**混合模型**」这一行（路由 `model-crew/mixed`）——provider 分组与可选行同名，选中后输入框 trigger 也显示「**混合模型**」。当前会话的每次请求由名单里的**主回答模型**执行（名单为空时按下面的回退规则）。
2. 选中后，下拉**最下面**（agent-team 之后，slot `conversation.input.model.options`，`order: 100`）出现勾选面板。面板只在本会话处于混合路由时显示，子代理会话不显示。
3. 在面板里操作：
   - **整行左键点击** = 勾选/取消（整行是一个 `button[role=switch]`，不是只点复选框）。
   - 勾选后，若该型号公布了多个推理档位，行下方出现**它自己的**思考等级滑条；档位与名称完全用该型号公布的（DeepSeek 4 档、端脑云 5 档、GPT 可能 7 档）。没有推理元数据的型号不显示滑条、也不存 effort；没有 4 档兜底。
   - 已勾选且多档的行上 `←`/`→` 可单步调档（端点钳住）；滑条拖拽/点击也可调。滑条在行内**不抢滚轮**（滚轮留给菜单滚动）。
   - 可选对话模型总数 > 8 时显示「找模型…」，按型号 id/名称、提供商 id/名称/展示名（含「端脑云」）大小写不敏感过滤；无匹配有提示；搜索不改变勾选。搜索框带「按 / 开始找」提示与 `aria-keyshortcuts="/"`：**焦点在面板内**时按 `/`（不含 Ctrl/Meta/Alt、不在输入框/可编辑区、非 IME 组合中）可聚焦搜索框；搜索框内的 `↑`/`↓` 留在搜索框（不再被宿主菜单抢走），`Escape`/`Tab` 仍交给宿主。
   - 非对话模型（id 含 `embedding`/`rerank`/`moderation`/`whisper`/`tts`/`transcri`，如端脑云的 `qwen3-embedding:latest`）从可选列表隐藏；不改 Host 配置。
   - 已勾选但**不在当前目录**（被移除，或因非对话模型被隐藏）的模型会集中显示在「**找不到的模型**」组，并附提示「这些模型不在列表里了。点一下就能移出。」；每行仍是 `role="switch"` 的整行按钮，**点击即移出名单**（不显示滑条）；该组在搜索时也始终显示，便于清理。孤儿仍计入名单数与主回答模型判定（孤儿为主回答模型时行上同样带「主回答」徽标，标题行回退显示 model id）。只有目录 ready 后才判定孤儿：首次加载或目录读取失败时不显示该组。
4. 名单**只对当前这场对话生效**，换一场互不影响；改动即时保存，没有保存键。
5. **点击不会误关菜单**：点面板里的标题、分组名、空白、说明、搜索框、滑条或重试按钮都不会关闭菜单；只有菜单外点击或 `Escape` 关闭（宿主行为）。目录读取失败、刷新失败、部分提供商失败三种提示都带「再试一次」重试按钮（`role="menuitem"`，可被 Tab/方向键到达）。

面板顶部现在有一块「省心区」：一眼看出「现在由 X 主回答 / 还有 N 个模型帮忙」，并写着「你只要提问，它们会自己分工：想办法、写代码、检查」，下面是「一键帮我选好」和「全部清空」两个大按钮。每行右侧有「加入 / 已加入」文字，不靠只认勾选符号。「全部清空」需要连点两次，第一次只变成「再点一次，全部清空」；清空后发送消息会先用默认模型回答，状态行会说明这一点。设置 → 模型路由里的排序列表默认折叠在「高级：改先用哪个账号」下面。

### 自适应模型路由与「模型路由」设置页

选择模型时只需要选**模型型号**，不再选提供商：同一型号在多个提供商下的行会合并为一行（`DeepSeek-V4.1-Flash` 与 `DeepSeek-V4-Pro` 分开，不会因为同属 DeepSeek 家族而混在一起），行上选的是当前排序里的第一个提供商，实际请求由 Host 端的 `llm/stream` 路由器按顺序尝试提供商。

- **设置页**：设置 → **模型路由**（`settings.section`，id `model-crew-routing`，`order: 36`）。列表与模型选择列表同步：只显示模型选择列表中可见的型号（遵循隐藏/可见模型设置，以及各提供商自己的目录过滤），名称使用统一的官方型号名；每个型号列出提供它的各提供商，可拖动行或用 ↑/↓ 调整尝试顺序，也可关闭「自动换用其他账号（建议打开）」。排序列表默认折叠在「高级：改先用哪个账号」下面，一般不用打开。
- **路由规则**：路由器读取实时的 LLM 目录，把不同提供商的模型 id 归一为同一型号（如 DeepSeek 账号的 `deepseek-flash` 与 WorkBuddy 的 `deepseek-v4.1-flash` → `DeepSeek-V4.1-Flash`），按设置里的 `routes` 顺序尝试；没有为某型号配置顺序时，先尝试这次请求原本选中的提供商（不悄悄换掉你选的那个），再按默认顺序回退到其它提供商（DeepSeek 账号 → DeepSeek 官方 → 目录中的其它提供商）；配置里缺失的提供商会排在后面作为回退。设置页仍会把默认顺序显示为可调整的起始顺序。
- **何时切换**：提供商在内容真正展示给用户前返回额度/余额不足（`QUOTA`、`ACCOUNT_QUOTA`、`QUOTA_EXCEEDED`、`MODEL_QUOTA_EXCEEDED`等）、鉴权/凭据（`AUTH`、`MISSING_CREDENTIAL`、`ACCOUNT_SIGN_IN_REQUIRED` 等）、限流、服务不可用、超时/传输、模型缺失、空响应/畸形响应（`EMPTY_RESPONSE`、`MALFORMED_RESPONSE`、`INVALID_RESPONSE`）等失败时，自动切换到该型号的下一个提供商；内容拒绝、请求非法、上下文超限、取消等不切换；已经展示过内容后的失败也不会重试到另一个提供商。
- **没额度却正常“回复”错误文本**：有些提供商（尤其是 WorkBuddy）在额度用尽/限流时会把配额信息当作普通回复文本发回来，而不是返回失败结束块。路由器会先缓冲回复开头：如果回复以错误样式开始（JSON `error`/`code` 信封、`workbuddy-bridge: upstream 429`/`上游 429`、`usage exceeds frequency limit`/`使用量已超出频率限制`、`该账号在此模型上已确认不可用`、积分/余额/额度不足/欠费、`系统繁忙`/`请求过于频繁` 等短错误），就不会把这段文本展示给用户，而是按一次失败继续尝试下一个提供商；若错误文本里带有 `恢复时间 2026-…Z` 或 `reset at …`，冷却时间会按该时刻计算。普通回答在约 96 个字符的正常开头后照常流式输出；以 JSON 或错误样式开头的回答会等到结束再判定，避免把正文里引用配额/429 的正常回答误判为错误。若所有提供商都只返回这种错误文本，最终会得到一条明确的失败结束块而不是把垃圾文本当成回答。只有回复开头像错误报告时才会检查内容；模型自由生成的普通（低质量）文本无法与正常回答区分，不做切换。
- **自适应冷却**：失败按（型号, 提供商）记录冷却（默认 60 秒；失败自带 `providerRetryAfterMs` 或可解析的重置时间时使用该时间），冷却中的提供商会排到健康提供商之后，成功后清除；因此额度用尽的提供商不会在后续请求里被反复撞上，冷却结束后自动恢复优先顺序。`reasoningEffort` 会映射到目标提供商实际公布的档位（不支持时用目标默认档位或省略）。
- **配置**：存在本插件 Config 的 `routingEnabled`（布尔，默认 `true`）与 `routes`（数组，`{ variant, name, providers: [...] }`），两者都是 `volatile`，保存后立即生效，不需要重启插件。插件不内置任何型号或提供商清单，目录变化与新提供商都会被自动发现。
- **与 family picker 同步**：`dsh-model-family-picker` 在路由启用时把同一型号的多个提供商行合并成一行，trigger 只显示官方型号名；它通过本插件公开的 `window.__dshModelCrewRoutingConfig` 读取实时路由配置，并在设置保存后收到 `dsh-model-crew-routing-changed` 事件重新渲染。反之，本插件面板通过 family picker 的 `orderGroups` 同步隐藏模型与型号合并后的行/显示名。未安装 family picker 或未启用路由时，仍然保留原来的按提供商显示与选择方式。
- **嵌套调用保护**：有些 provider 适配器在流内部还会再次调用 `llm.stream`（例如 `dsh-vision-router` 的 vision twin 把请求转交给原生 provider）。路由标记保持为可枚举 Symbol，并且已路由的流在 `AsyncLocalStorage` 作用域里迭代，所以这种内层转发不会再次进入路由瀑布；否则当 vision 提供商排在顺序前面时，请求会被反复送回自身，递归直到 Host 堆耗尽。
- **命名一致性**：`routing.js` 的 `officialModelName` / `variantKeyOfName`、本插件 `client.js` 的镜像以及 `dsh-model-family-picker` 的命名实现逐字一致，routing / family-picker-runtime 测试会校验这一点。

### 主回答模型与优先级

主回答模型 = 已勾选模型里在优先级表中胜出的那个：表内越靠前越优先；表外型号排最后，同优先级按**勾选先后**。UI 上：主回答模型所在行有「**主回答**」徽标，面板顶部写着「**现在由 <名称> 主回答**」；提示词段与 `crew_list` 也标主回答模型，`crew_list` 还显示当前主模型（混合路由时即「混合模型」）。

顺序（`index.js` 的 `PRIORITY_ORDER`；`client.js` 逐字镜像，integration 测试校验两份一致）：

```
 1. Gemini 4 Neon      2. Gemini 4 Carbon    3. Gemini 4 Hydrogen   4. Gemini 3.x
 5. Grok 5             6. Grok 4             7. DeepSeek Pro         8. DeepSeek Flash
 9. GPT-6.2 Astra     10. GPT-6.2 Sol       11. GPT-6.1 Sol         12. GPT-6 Astra
13. GPT-6 Sol         14. Claude Opus 5.5   15. Claude Fable 5.1    16. Claude Opus 5
17. Claude Sonnet 5.5  18. Claude Haiku 5.5  19. Kimi K3.1 Pro       20. Kimi K3
21. Kimi K2           22. Qwen 3.6 Max      23. Qwen 3.6            24. Qwen 3
25. GLM 5.3 FlashX    26. GLM 5.3           27. GLM 5.2             28. GPT-5.6
29. GPT-5             30. o3               31. o4-mini
```

按型号 id 用不区分大小写的家族正则匹配（`gemini-4-neon`、`deepseek-v4-pro`、`gpt-6-astra` 等写法均可）；表外型号同优先级=最后，按勾选先后。

### 名单为空、新会话与默认模型

选择「混合模型」这一行和选择其它任何模型一样，会被 DSH 会话控制器保存为**部署默认模型**（也就是说：部署默认会被改写成混合路由）。插件只在**当前进程内**记住上一个真实默认（`WeakMap`，进程结束/重启即清空；原来的真实默认名不会被插件持久保存）。空名单时依次解析真实目标：

1. 部署默认（若它是真实模型）；
2. 插件在当前进程内记住的上一个真实默认（切到混合路由前看到的那个）；
3. 进程重启、没有记忆时，从可用目录挑一个真实模型：提供商优先 `deepseek-account`（其次 `deepseek-official`，再其他）；型号优先 `deepseek-flash`，其次 id 含 `flash`，再否则该提供商首个模型；
4. 都取不到才报错（提示回「模型下拉 → 混合模型」勾选，或先设部署默认）。

**想保留原来的真实默认**：把部署默认设回那个真实模型（插件不会替你恢复或改写它）。否则重启后原默认名不再保留，空名单会走第 3 步的目录回退。新会话默认跟随部署默认（若默认已是混合路由，新会话也走混合路由，空名单按上述回退）；旧版本留下的 mixed+effort 选择会在 agent 创建/恢复时自动归一为不带 effort 的混合选择（全局思考档位不再挂在伪模型上）。

### 保存与并发

- 名单按会话存在本插件条目 Config 的 `sessions`（`volatile`）：`[{ sessionId, models: [{ provider, model, effort }] }]`。只改当前会话那一条，其他会话条目保留；未知/非法/多余字段被规范化掉；取消最后一个模型会移除该会话条目。
- 每次点击/拖拽即时写入（无保存键）。写入走单飞队列：快速连点/连拖被合并；每次写前重读 `form.getSnapshot()`，用最新 sessions 重放未完成操作，并带上数值 `revision` 作为 `expectedRevision`（乐观并发栅栏）。
- 冲突（`false`/revision 不匹配）时自动用最新快照重放未完成操作并重试一次；二连败或抛异常才显示错误并回落到 Host 值。
- 不锁 UI、保存不重挂滑条；保存中标题右侧显示「保存中…」；菜单关闭/卸载后已排队的写入继续排空，不丢；没有 sessionId 不写。

### 余额

启用家族选择器时显示在**每一行右侧**（行名带 `- 提供商`）；内置选择器（按提供商分组）时显示在分组标题右侧。每 60s 缓存并去重（搜索/重渲染/重开不重复请求）：

- `deepseek-account`：账号余额（`remote.account.getBalance`；账号能力经可选的 `ctx.get('remote.account')` 懒解析，不注入 `remote.account`）；
- 其它提供商：`api/dsh-account-balance-rows/balances?providers=…` 中继，需安装 `dsh-account-balance-rows`；`deepseek-official` 不借用账号余额；
- `workbuddy`：同一中继（Host 读取 `workbuddy-to-dsh` 的本地桥 `/v1/quota`，本地回环令牌不出本机），积分按 **¥50/1,000 积分**（加量包挂牌价）折算成人民币显示，例如 `375 积分 ≈ ¥18.75`；需要 `workbuddy-to-dsh` 正在运行并已登录，否则该行不显示余额；汇率可在 `%DSH_HOME%/dsh-account-balance-rows.json` 的 `workbuddy.creditCnyPer1000` 覆盖；
- 缺账号能力/中继时只是不显示余额，面板照常可用；失败保留旧值并冷却一个 TTL。

分组展示名去掉 `-account` / 账号 / 账户 后缀再映射：`deepseek-account`→DeepSeek、`cephalon`→端脑云 等（`GROUP_NAMES`）。

## 模型看到的工具

工具 description 是英文；工具结果、错误与提示词段是中文。子代理调用 `crew_*` 会被拒绝（返回「子代理不参与混合…」）。

| 工具 | 行为 |
|---|---|
| `crew_list` | 列出本会话名单、主回答模型、当前主模型，以及 12 维能力路由表（语言理解、数学推理、代码生成、科学知识、常识推理、长上下文、多模态、指令遵循、工具调用、创意写作、事实准确性、安全对齐）和每个成员的强/弱项；子代理调用返回不参与提示。 |
| `crew_ask` | 向名单里某模型提问并等待回答，把答案放进工具结果；取消会停止并释放子代理；结果超过 24000 字符截断并注明剩余字符数；没有最终文本或非正常停止会给出停止原因/诊断；`model` 支持型号 id、`provider/model` 或唯一片段（大小写不敏感），歧义会列出多个匹配。适合总结、翻译、审查、第二意见。 |
| `crew_spawn` | 在后台起子代理（`delivery: parent`），立即返回子代理名与子代理会话 id；`name` 可选，1–32 个小写字母/数字/连字符、字母开头、不能是 `lead`；`cwd` 可选；`description` 作短标签（空则回退 `crew <model>`）；子代理不参与混合；递归上限 `maxDepth` 取自 Host subagent 策略。适合写实现、重构、调研等多步工作。 |

## 和 dsh-codex-effort-slider 的关系

不冲突，两者改的不是一个东西：

- **codex 滑条**在输入框右侧（`conversation.input.right`），调的是**当前会话主模型**的思考等级，适合连续拖动、滚轮、`↑`/`↓` 切 Flash/Pro（主滑条行为不变）。
- **本插件**在模型下拉里（`conversation.input.model.options`），调的是**参与混合的某个模型**的思考等级。行内滑条**直接复用** `dsh-codex-effort-slider` 的真实组件（`window.__dshCodexEffortSlider.mount`），不是仿制品；该插件未加载或挂载失败时退化为原生 `<select>`。滑条在行内不抢滚轮；键盘调档走行的 `←`/`→`。
- 行内滑条在同一份档位列表、`label` 与 `disabled` 不变时只挂载一次，之后由 `handle.update(state)` 驱动（调档/`activeId`、分组名、型号名走 `update`）；档位列表、`label`、`disabled` 变化会重挂滑条以保持正确显示（保存本身不重挂；目录刷新若改变档位/名称才会重挂，也不会清空列表）。

## 和 dsh-model-family-picker（按模型家族分组）的关系

如果启用了 `dsh-model-family-picker`（它用 `priority: -1` 覆盖 `conversation.input.model`，把模型按 DeepSeek/Claude/GPT/Gemini… 家族分组），本插件仍可正常使用：

- 混合路由会成为模型列表**最下面**的「混合模型」家族，行名与 trigger 都只显示「混合模型」（不再出现「混合模型 - 混合模型」或「混合模型/混合模型」）。
- **排序同步**：启用家族选择器时，勾选面板直接调用它公开的 `window.__dshModelFamilyPicker.orderGroups(groups)`（`version: 1`），所以**家族分组、族内顺序、行显示名（`模型名 - 提供商`）与模型选择界面完全一致**；余额改为显示在每一行右侧（同一提供商会在其各行重复显示）。切回内置选择器（该 API 不存在）时，面板恢复按提供商分组、余额在分组标题右侧，与内置选择器一致。API 只提供排序/显示，勾选、滑条、写入队列仍由本插件负责。
- 槽位声明是排他的：覆盖者不能渲染内置选择器的 `conversation.input.model.options` 子槽位。因此 `dsh-model-family-picker` 声明了自己的 `dsh-model-family-picker.options` / `.pane` 子槽位；本插件把同一份面板同时注册到内置槽位和该子槽位。切回内置选择器时用内置槽位；启用家族选择器时，面板显示在根菜单「模型 / 推理等级」两行之后（即菜单最下面），整行勾选、真实滑条、搜索、孤儿行、保存队列等行为不变。
- **已知限制**（由 family picker 的覆盖方式决定，不是本插件造成）：它目前不渲染内置的 `agent-team` 入口与其设置面板。若同时需要 Agent Team，可暂时停用 `dsh-model-family-picker`，或在 family picker 里补齐该入口。

## 实现与数据

- **路由**：`createCrewAdapter` 注册 `model-crew/mixed`；provider 组名与可选行名都是「混合模型」（选中后 trigger 显示「混合模型」）；`stream` 只把请求转给主回答模型（或空名单回退目标），名单 seat 的 effort 优先、请求级 effort 兜底；转发时目标不支持的档位降级为型号默认或丢弃，不泄漏给目标模型；`prepareCall` 按运行时要求绑定元数据与分发。
- **元数据**：`resolveModel` 公布 identity + `context`（取自部署默认/记住的真实默认/回退真实模型；都取不到用 262144）+ `inputModalities: ['text', 'image']`（固定公布，**不**从部署默认复制）；**不**公布 `reasoning`（因此隐藏 composer 整体思考等级控件，由每模型滑条负责），也不从默认复制 `defaultMaxTokens`/`systemPromptUpdate`/`toolUpdate`。`imageRequestTarget` 委托部署默认/记住的真实默认并返回 `{ width, height, maxImageBytes, imageTargetBytes }`（取不到时用 identity 投影且字段齐全）；`imageRequestPricing` 同样委托；`providerRetryPolicy` 返回 `undefined`（走正常默认重试）。
- **图像**：因为路由公布 `inputModalities: ['text', 'image']`，`read_image`、office 渲染、CUA 的硬门禁在混合路由下通过（**图像准入不按主回答模型限制**）；图像会进入混合路由——支持图像的主回答模型收到图，纯文本主回答模型由内层目标按自身模型事实投影为占位；`imageRequestTarget`/`imageRequestPricing` 仍取部署默认/记住的真实默认，只影响图像尺寸/CUA 与 token 计量。
- **启动**：`apply` 先读 `agentDefaultModel.currentSelection()`，是真实模型就记住（seed，进程内 `WeakMap`）。若默认是 `model-crew/mixed` 且本进程还没记住真实默认，`whenLlm` 回调会 `void fallbackRealTarget(ctx)` 预热一次（`fallbackFlights` 单飞，与首个请求共享；失败静默，随后请求再试/报错）。路由自检只对 `model-crew/mixed` 调 `listModels` + `resolveModelInfo`，**不遍历其它 provider**；`llm` 通过 `ctx.inject(['llm'])` 接入，晚到也能注册；启动失败只 `warn`，就绪 `info`。
- **提示词段**：`tool:crew`，order 取 `TOOL_SUBAGENT + 10`（取不到用 2810），`interpolate: false`；按调用者 Session 计算名单；子代理、受限工具、空名单时返回空；内容含主回答模型、名单强弱项、12 维路由表与工作方式，并提醒按每个模型的思考档位分配任务。
- **数据**：名单只存在本 profile 的设置文档（本插件条目的 `sessions`）。勾选模型发出的请求带该模型的提供商、型号和思考等级，费用与数据去向取决于对应提供商；余额读取走账号服务或中继；除此之外插件不向别处发送数据，没有额外遥测。

## 性能

- 目录：模块级缓存（30s TTL）+ 单飞；重开菜单即时显示缓存；过期后台刷新且**不清空**已有列表（不闪烁；档位列表/名称没变时滑条不重挂，变了才重挂）；首次空结果 1.2s 后最多重读 2 次；失败保留旧列表并提示/「重新读取」；部分提供商目录失败给非阻塞警告，不影响其它分组；error/stale/partial 三种提示都可重试；目录不含 `model-crew` 伪分组与非对话模型。
- 搜索是本地过滤；隐藏/清空时重置查询，不触发目录重读；`/` 只在面板内聚焦搜索框（条件见「怎么用」）；孤儿组不受搜索过滤。
- 余额：60s 缓存、按提供商去重、失败冷却一个 TTL；账号余额经可选的 `ctx.get('remote.account')` 懒解析（不注入 `remote.account`）；WorkBuddy 积分走同一余额中继（Host 读 `workbuddy-to-dsh` 的本地桥 `/v1/quota`），`CREDITS` 显示为 `375 积分`，混合面板逐行可见。
- 写入：单飞合并、不锁 UI、不重挂滑条（保存只更新档位值）；`detach` 后继续排空。
- 滑条：同一档位列表 + `label` + `disabled` 下只挂载一次，调档/`activeId`、分组名、型号名走 `update`；档位列表、`label`、`disabled` 变化会重挂以保持正确显示。

## 键盘与无障碍

- 模型行是真实 `<button type="button" role="switch">`，`aria-checked` 反映勾选。`aria-label`：未勾选时为「参与混合：<型号>」；已勾选但该型号只公布 0/1 个档位时为「从混合中移除：<型号>」（不带档位）；已勾选且公布多个档位时为「从混合中移除：<型号>（当前推理等级：<档位>）」。`aria-keyshortcuts` 仅对已勾选多档行标 `ArrowLeft ArrowRight`；有 `focus-visible` 样式。「已不在当前目录」的孤儿行同样是 `role="switch"`、`aria-checked=true`，`aria-label` 为「从混合中移除：<型号 id>」，点击即移出；移除时若该行持有焦点，会先把焦点停到搜索框/其它可聚焦行/面板容器，避免焦点掉到 `<body>` 让宿主关菜单。
- `↑`/`↓`：在根菜单的行间移动焦点（宿主菜单行为，行不拦截）。`Enter` 或 `Tab`：激活当前聚焦行（行=切换勾选；重试按钮=重新读取；宿主菜单的确认键；原生 button 激活同样走 click）。`←`/`→`：已勾选且多档的行单步调档，端点钳住。`Escape`：关闭菜单（宿主行为）。
- 搜索框：焦点在面板内时按 `/`（不含 Ctrl/Meta/Alt、不在输入框/可编辑区、非 IME 组合中）聚焦搜索框；搜索框内 `↑`/`↓` 只走搜索框自身行为（不冒泡到宿主的行焦点）；`Escape`/`Tab` 仍交给宿主。搜索框带 `title`/`aria-description`「按 / 聚焦搜索」与 `aria-keyshortcuts="/"`。
- 重试按钮是 `role="menuitem"` 的按钮，可由宿主菜单的 `↑`/`↓` 与 `Tab` 到达并激活；目录 error/stale/partial 三种提示都带它。
- 滑条自身用鼠标/触摸拖动或点击轨道；键盘调档走行的 `←`/`→`（滑条位于宿主 Tab 行规则之下，行键是键盘路径）。滑条在行内不抢滚轮。
- 控件不可用的情形：只读（`snapshot.status === 'ready'` 且 `snapshot.writable !== true`）时行与滑条禁用并显示「只读」；设置不可用（`snapshot.status === 'unavailable'`）时显示「设置暂不可用…」；配置加载中显示「加载中…」并锁定控件（目录加载中同样显示「加载中…」，此时还没有可操作的行）。

## 真实滑条补丁与升级

行内挂载 API 由 `dsh-codex-effort-slider@1.9.0` 提供，已固化在：

- `~/.dsh/local-packages/dsh-codex-effort-slider/lib/client.js`
- `~/.dsh/profiles/desktop/node_modules/dsh-codex-effort-slider/lib/client.js`（与上者同字节副本）

（`~` 指用户主目录；本机实际位置在 `C:\Users\pyy31\...`，即 `~/.dsh`。）

改动：`window.__dshCodexEffortSlider` 提供 `version`、`mount`、`CodexEffortSlider`；`mount(el, { state, disabled, label, onChange })` 返回带 `.update(state)` 的 disposer；行内 `title`/`aria-label` 用 `label`（如 `GLM-5.3 推理等级：High（←/→ 调档位） · v1.9.0`），行内不再提示滚轮/`↑↓`；主滑条行为不变；改前备份为 `client.js.bak-pre-model-crew-api`。

`test/codex-api.test.mjs` 静态校验两处副本逐字节一致、API 形态、`label` 透传、行内 title 文案与主模式接线；补丁丢失或两副本不一致时失败（本机未安装该插件时打印 `skip` 并以 0 退出）。

**升级 `dsh-codex-effort-slider` 后**：重跑 `node test/codex-api.test.mjs`；若失败，把同样的行内挂载补丁重打到新版本的 `lib/client.js`，再同步 profile 副本并重跑。升级本插件不会覆盖 codex 滑条。

## 限制

- **主会话仍只跑在一个真实模型（主回答模型）上**；混用是把子任务委派给其它勾选模型，不是把会话本身变成逐请求路由器；子代理会话不参与混合，`crew_*` 会被拒绝。
- **部署默认会被改写**：选「混合模型」与选其它任何模型一样，会把部署默认保存成混合路由；插件只在**进程内**记住上一个真实默认（`WeakMap`），重启即清空、原真实默认名不再保留，空名单回退到目录（`deepseek-account`/`deepseek-flash` 优先）。想保留原来的默认，请把部署默认设回那个真实模型。
- **上下文元数据借用默认**：混合路由的 context 窗口取自部署默认/记住的真实默认/回退真实模型，无法逐会话知道主回答模型；混用模型的上下文窗口差异大时，压缩阈值可能与实际主回答模型不一致。建议把部署默认设成与主回答模型接近的型号。
- **图像尺寸/计量取自默认**：`read_image`、office 渲染、CUA 在混合路由下可用、图像准入不按主回答模型限制（见「实现与数据」）；但 `imageRequestTarget`/`imageRequestPricing` 仍取自部署默认/记住的真实默认，只影响图像尺寸/CUA 与 token 计量，可能与实际主回答模型不一致。
- **历史与事件**：历史 source 记为 `model-crew/mixed`；跨提供方 reasoning replay 会被 DSH 剥离/降级；压缩/用量按混合路由归集；一次混合请求会在内部再经过一层 `llm/stream`（监听者可能看到内外两次事件）。
- **分组顺序**：模型列表里「混合模型」provider 分组排在最后目前是适配器注册顺序的结果（DSH 核心只固定 DeepSeek 账号/官方在前）；保存其它提供商设置触发路由重建可能改变该分组顺序；菜单内的混合模型选择区始终在最后（order 100）。
- **非对话模型隐藏是启发式**：按 id 正则 `embedding|rerank|moderation|whisper|tts|transcri` 判断；名字命中这些词的对话模型也会从可选列表隐藏，未命中的非对话模型仍可能显示；不改 Host 配置。已勾选但被隐藏或不在当前目录的模型会进入「已不在当前目录」组，可整行取消（不会「无法取消」）；孤儿行没有滑条、不能调档，只能移出名单（若模型回到目录，会按普通行重新出现）。
- **能力表是启发式**：12 维评分/强项来自公开评测整理（2026-11/12），表外型号按中性 3 分；只用于 `crew_list`/提示词的分派参考，**不参与主回答模型选择**（主回答模型只看优先级表）。
- **子代理依赖**：需要 profile 能起进程内 `spawn` 子代理（`crew_ask`/`crew_spawn` 走 `ctx.subagents.startActivation` 的 `spawn` 后端）；该后端不可用时这两个工具报错，勾选/滑条/保存仍可用。余额依赖账号服务或 `dsh-account-balance-rows` 中继。
- **界面语言与命名**：只提供 zh/en，中英字典 key 对齐；Host 显示名 provider 分组与可选行都是「混合模型」，在所有界面语言下都是中文（无本地化钩子），选中后 trigger 也显示「混合模型」；面板标题跟随界面语言（zh「混合模型」/ en「Model crew」）；客户端字典里 `mixLabel`/`mixRouteName` 的英文名都是 `Model crew`（用于行内滑条的合成目录状态）；工具结果/错误/提示词段为中文，工具 description 为英文。
- **字段规范化**：未知/多余字段会被规范化掉；清空会话最后一个模型会移除该会话条目；没有 sessionId 不写。
- `index.js.broken` / `index.js.mojibake` 只是旧版本存档，位于 `backup/`，不打包、不参与运行。

## 测试与备份

离线套件不依赖运行中的 Host，共七个文件：四个必需套件（`host` 259 项 + `client` 103 项 + `integration` 12 项 + `codex-api` 16 项）加可选的 `family-picker` 8 项、`family-picker-runtime` 10 项、`routing` 36 项，合计 **444** 项。`codex-api` 在本机未安装 codex 滑条时 skip（两副本都缺→PASS、计 0 checks；只缺一份→codex-api 自身失败）；`family-picker` 在本机未安装 `dsh-model-family-picker` 时 skip。`node test/run-all.mjs` 实测：7 files / 7 passed / 0 failed，444 checks / 0 failures，`RESULT: PASS`：

| 文件 | 覆盖 | checks |
|---|---|---|
| `test/host.test.mjs` | 工具注册/参数/中文消息、命名回退（混合模型）、主回答模型与优先级、空名单与默认回退、adapter 元数据（`context`/`inputModalities`）与图片/重试委托、`stream` 路由与 effort 降级、`assertRoute`、取消与释放、`ctx.inject` 晚到、启动自检（含 pseudo 默认预热）、prompt section | 259 |
| `test/client.test.mjs` | bundle/slot/inject 注册、静态回归（不关菜单、旧代码移除、onClick 仅限预期控件）、i18n 对齐、sessions/搜索/优先级/余额/inlineMixState/orphanModels/familyViewOf/filterFamilies 纯函数、写入队列合并/冲突重试/生命周期、目录与余额缓存（TTL/单飞/空结果重试/accountFace）、组件渲染（整行勾选/滑条/主回答徽标/`/` 搜索快捷键/孤儿组/三种重试 `menuitem`/回退 select/同步家族视图与逐行余额/一键选好与两次清空/输入框旁一键开启与只读保护） | 103 |
| `test/integration.test.mjs` | priority 表两份同步与主回答模型一致、命名回退（混合模型）与 `inputModalities`、面板写入 → Host 读取/工具路由、取消/清空名单后主回答模型变化、错误提示指向「模型下拉 → 混合模型」、多会话隔离、中文文案 | 12 |
| `test/codex-api.test.mjs` | codex 滑条补丁静态校验（见上节；未安装时 skip） | 16 |
| `test/family-picker.test.mjs` | 可选：`dsh-model-family-picker` 兼容契约（子槽位声明/渲染、混合模型家族置底与「混合模型」标签、焦点包含 switch 行、排序 API `orderGroups`、本插件双槽位注册与同步家族视图；未安装时 skip） | 8 |
| `test/family-picker-runtime.test.mjs` | 可选：家族选择器运行时与路由配置桥接 | 10 |
| `test/routing.test.mjs` | 自适应提供商路由、型号命名归一、厂商排序与回退判定 | 36 |

`run-all.mjs` 自动发现 `test/*.test.mjs`（要求四个必需套件都在；额外 `*.test.mjs` 也会被跑），锚定自己所在目录（任意 cwd 均可），给子进程注入 `ELECTRON_RUN_AS_NODE=1`；只有 `failed === 0 && problems.length === 0` 才 `RESULT: PASS` 并 exit 0——套件非零退出、退出 0 但 `failures > 0` 或没有 `checks: N failures: N` 汇总、缺必需套件、或任意 problems 都判 FAIL 并 exit 1：

```powershell
# 普通装了 Node 的机器：在插件目录下运行（换任意 cwd 时把 test/run-all.mjs 换成绝对路径）
node test/run-all.mjs

# 本机没有独立 node（Electron-as-node 的 DSH 安装；$env:DSH_NODE_EXECUTABLE 由 DSH 注入）
$env:ELECTRON_RUN_AS_NODE = '1'
& $env:DSH_NODE_EXECUTABLE test/run-all.mjs
```

`npm test` 等价于 `node test/run-all.mjs`（`package.json` 的 `scripts.test`），普通 Node 环境直接可用。`host.test.mjs` 需要能解析 `@deepseek-ai/schemastery`；本目录 `node_modules/@deepseek-ai/schemastery` 链接到本 profile 已有那份，全新环境 `pnpm i` 即可。

`backup/` 是旧版本存档（`index.js.broken`、`index.js.mojibake`），不打包、不参与测试；`package.json` 的 `files` 只含运行时文件（`index.js`、`client.js`、`cordis.patch.yml`、`locale/*.json`、`icon.svg`、`README.md`），不含 `backup/` 与 `test/`。

---

# Model crew (English)

Use a set of added models **inside one conversation**: you tick the participants and their reasoning levels, the **chief** (the highest-priority ticked model) runs every request of this conversation, and hands suitable subtasks to the other models in the roster. The main conversation still runs on a single real model — mixing delegates work, it is not a per-request router.

> Verified on DSH NEXT 2.0.26-next / DSH 0.2.3-alpha.4. This plugin declares no `engines.dsh` gate (so older 0.2.x is not rejected).

## Easiest way to use it

1. Tap the big **Let two models help** button next to the message box. One tap picks two models and switches this chat to the mixed route; you do not need to open the model menu. Once on, the button reads **Two models are helping**.
2. If the mix is already on but has no models, the button reads **Pick the models**; tap it once.
3. Send your message. To change models, open the model menu and tap a model to add or remove it. Tap **Clear all** twice to start over.

You do not need to change the “How hard to think” sliders or the model routing settings. The panel uses larger text and buttons, and shows who is answering at the top.

## How to use

1. Open the composer's **model dropdown** and pick the **混合模型** row in the **混合模型** (Model crew) group (route `model-crew/mixed`) — the provider group and its selectable row share the name, and the trigger then also shows **混合模型**. Each request of this conversation runs on the roster's **chief** (an empty roster uses the fallback rules below).
2. The tick panel then appears at the **bottom** of the dropdown (after agent-team; slot `conversation.input.model.options`, `order: 100`). It is shown only while this conversation is on the mixed route; subagent sessions do not see it.
3. In the panel:
   - **Left-click a whole row** to tick/untick it (the row is a `button[role=switch]`, not just a checkbox).
   - After ticking, a model that advertises several reasoning levels gets **its own** effort slider below the row; stops and names are exactly what the model advertises (DeepSeek 4, Cephalon 5, GPT may have 7). A model without reasoning metadata gets no slider and stores no effort; there is no generic 4-stop fallback.
   - On a ticked multi-stop row, `←`/`→` steps one level (clamped at the ends); dragging or clicking the slider also changes it. The inline slider **never steals the wheel** (the wheel keeps scrolling the menu).
   - A 「搜索模型…」 / “Search models…” field appears when the catalog holds more than eight selectable chat models; it filters case-insensitively by model id/name and provider id/name/display name (including 「端脑云」); no match shows a hint; filtering never changes ticks. The field carries the “Press / to focus search” hint and `aria-keyshortcuts="/"`: with focus inside the panel, `/` (no Ctrl/Meta/Alt, not in a text input/editable region, not during IME composition) focuses the search box; `↑`/`↓` inside the box stay there instead of moving Host menu focus, while `Escape`/`Tab` still reach the Host.
   - Non-chat models (id containing `embedding`/`rerank`/`moderation`/`whisper`/`tts`/`transcri`, e.g. Cephalon's `qwen3-embedding:latest`) are hidden from the list; Host configuration is untouched.
   - Ticked models that are **not in the current catalog** (removed, or hidden as non-chat entries) are collected under the 「**已不在当前目录**」 / “**Not in the current catalog**” group with the hint “These ticked models are missing from the current catalog or hidden; click a row to remove it from the mix.” Each row is still a whole-row `role="switch"` button: click it to remove the model (no slider). The group stays visible under search so orphans can always be cleared. Orphans still count toward the roster size and chief selection (an orphan chief keeps its Chief badge on the row, and the title line falls back to its model id). It is shown only once the catalog is ready (not during the first load or a hard catalog error).
4. A roster applies **to the current conversation only**; another conversation is unaffected. Changes save immediately — there is no save button.
5. **Clicking never closes the menu by accident**: clicking the title, group headings, blank space, notes, search field, slider or retry button does nothing but interact; only an outside click or `Escape` closes it (Host behaviour). All three notes (catalog error, stale refresh, partial provider failure) carry a “Reload” retry button that is a `role="menuitem"`, reachable and activatable from the Host menu's Tab/arrow navigation.

### Chief and priority

The chief is the ticked model that wins the priority table: earlier entries win; models outside the table rank last, and ties keep **tick order**. In the UI the chief's row carries a **Chief** badge and the panel shows **Chief: <name>** below its title; the prompt section and `crew_list` also name the chief, and `crew_list` shows the current main model (「混合模型」 while on the mixed route).

Order (`PRIORITY_ORDER` in `index.js`; `client.js` mirrors it verbatim and the integration test asserts both copies agree):

```
 1. Gemini 4 Neon      2. Gemini 4 Carbon    3. Gemini 4 Hydrogen   4. Gemini 3.x
 5. Grok 5             6. Grok 4             7. DeepSeek Pro         8. DeepSeek Flash
 9. GPT-6.2 Astra     10. GPT-6.2 Sol       11. GPT-6.1 Sol         12. GPT-6 Astra
13. GPT-6 Sol         14. Claude Opus 5.5   15. Claude Fable 5.1    16. Claude Opus 5
17. Claude Sonnet 5.5  18. Claude Haiku 5.5  19. Kimi K3.1 Pro       20. Kimi K3
21. Kimi K2           22. Qwen 3.6 Max      23. Qwen 3.6            24. Qwen 3
25. GLM 5.3 FlashX    26. GLM 5.3           27. GLM 5.2             28. GPT-5.6
29. GPT-5             30. o3               31. o4-mini
```

Matching uses case-insensitive family regexes on the model id (`gemini-4-neon`, `deepseek-v4-pro`, `gpt-6-astra` and similar spellings all match); unlisted models tie at the end and keep tick order.

### Empty roster, new sessions and the default model

Selecting the 混合模型 row, like selecting any other model, makes the DSH session controller save it as the **deployment default model** — in other words, the deployment default is rewritten to the mixed route. The plugin remembers the last real default only **in-process** (`WeakMap`; cleared when the process ends or restarts; the original real default name is not persisted by the plugin). An empty roster resolves a real target in this order:

1. the deployment default, when it is a real model;
2. the last real default remembered in this process (the one seen before switching to the mixed route);
3. after a restart with no memory, a real model from the catalog: provider `deepseek-account` first (then `deepseek-official`, then others); model `deepseek-flash` first, else an id containing `flash`, else the provider's first model;
4. only when none exists does it error (pointing back at 模型下拉 → 混合模型, or at setting a deployment default).

**To keep the original real default**, set the deployment default back to that real model (the plugin will not restore or rewrite it for you). Otherwise the old default name is gone after a restart and an empty roster uses the step-3 catalog fallback. New sessions follow the deployment default (if it is already the mixed route, new sessions also start on it and an empty roster uses the fallback above). A stale mixed+effort selection left by an older build is normalized on agent creation/resume to a mixed selection without effort (the shared global effort is no longer attached to the pseudo model).

### Saving and concurrency

- The roster is stored per conversation in this plugin entry's Config `sessions` (`volatile`): `[{ sessionId, models: [{ provider, model, effort }] }]`. Only the current conversation's entry is written; other conversations' entries are kept; unknown/invalid/extra fields are normalized away; unticking the last model removes that conversation's entry.
- Every click/drag writes immediately (no save button). Writes go through a single-flight queue: rapid clicks/drags are merged; right before each write the writer re-reads `form.getSnapshot()`, replays unconfirmed actions onto the latest sessions and passes the numeric `revision` as `expectedRevision` (optimistic concurrency fence).
- On a conflict (`false`/revision mismatch) the writer re-reads the snapshot, replays the outstanding actions and retries once; only a second failure or a thrown mutation shows an error and falls back to the Host value.
- The UI is never locked and saving never remounts a slider; 「保存中…」 / “Saving…” appears beside the title; writes already queued keep draining after the menu closes or the panel unmounts; no sessionId means no write.

### Balances

Shown at the **right of each row** while the family picker is active (row names carry ` - provider`); with the shipped selector (provider groups) it sits at the right of each group heading. Cached for 60 s and de-duplicated (search/re-render/re-open does not re-request):

- `deepseek-account`: the account balance (`remote.account.getBalance`; the optional account face is resolved lazily through `ctx.get('remote.account')`, without injecting `remote.account`);
- other providers: the `api/dsh-account-balance-rows/balances?providers=…` relay, which needs `dsh-account-balance-rows`; `deepseek-official` never borrows the account balance;
- `workbuddy`: the same relay (the Host reads the `workbuddy-to-dsh` local bridge's `/v1/quota`; the loopback token never leaves the machine) converts credits to CNY at **¥50 per 1,000 credits** (the add-on pack list price), so `375 积分 ≈ ¥18.75`; the row shows no balance unless `workbuddy-to-dsh` is running and signed in; override the rate with `workbuddy.creditCnyPer1000` in `%DSH_HOME%/dsh-account-balance-rows.json`;
- a missing account/relay capability only hides balances — the panel keeps working; failures keep the last value and cool down for one TTL.

Group titles strip `-account` / 账号 / 账户 suffixes and map known ids: `deepseek-account`→DeepSeek, `cephalon`→端脑云, etc. (`GROUP_NAMES`).

## Tools the model sees

Tool descriptions are English; tool results, errors and the prompt section are Chinese. A subagent calling `crew_*` is refused (「子代理不参与混合…」).

| Tool | Behaviour |
|---|---|
| `crew_list` | Lists this conversation's roster, chief, current main model, a 12-dimension capability routing table (language, math, code, science, common sense, long context, multimodal, instruction following, tool use, creative writing, factual accuracy, safety) and each member's strengths/weaknesses; a subagent call returns the not-in-the-mix notice. |
| `crew_ask` | Asks one model in the roster and waits for the answer in the tool result; cancelling stops and releases the child; answers over 24,000 characters are truncated with the remaining count; missing final text or an abnormal stop reports the stop reason/diagnostic; `model` accepts a model id, `provider/model` or a unique fragment (case-insensitive), and an ambiguous fragment lists the matches. Suits summarizing, translation, review and second opinions. |
| `crew_spawn` | Starts a background subagent (`delivery: parent`) and immediately returns the child name and child session id; optional `name` (1–32 lower-case letters/digits/hyphens, starting with a letter, never `lead`); optional `cwd`; `description` is the short label (falls back to `crew <model>`); children do not take part in the mix; recursion cap `maxDepth` comes from the Host subagent policy. Suits implementation, refactoring, research and other multi-step work. |

## Relation to dsh-codex-effort-slider

No conflict — they edit different things:

- the **codex slider** sits on the composer's right (`conversation.input.right`) and changes the **current session model's** effort, with continuous dragging, wheel and `↑`/`↓` Flash/Pro switching (main slider behaviour unchanged);
- **this plugin** sits in the model dropdown (`conversation.input.model.options`) and changes **one model in the mix**. Its inline slider **reuses the real `dsh-codex-effort-slider` component** (`window.__dshCodexEffortSlider.mount`), not an imitation; when that plugin is absent or mounting fails, the row falls back to a native `<select>`. The inline slider never steals the wheel; keyboard stepping goes through the row's `←`/`→`.
- The inline slider mounts once while the same stop list, `label` and `disabled` hold, then is driven by `handle.update(state)` (effort/`activeId`, group name and model name go through `update`); changes to the stop list, `label` or `disabled` remount it to keep the display correct (saving never remounts it; a catalog refresh only remounts when stops/names actually change, and never clears the list).

## Relation to dsh-model-family-picker (family-grouped model list)

When `dsh-model-family-picker` is enabled (it overrides `conversation.input.model` at `priority: -1` and groups models by DeepSeek/Claude/GPT/Gemini… families), this plugin still works:

- the mixed route becomes the **bottom** 「混合模型」 family; both the row and the trigger read 「混合模型」 (no more 「混合模型 - 混合模型」 or 「混合模型/混合模型」);
- **synced ordering**: while the family picker is active the panel calls its `window.__dshModelFamilyPicker.orderGroups(groups)` API (`version: 1`), so the **family grouping, within-family order and row display names (`model - provider`) match the model list exactly**; balances move to the right of each row (repeated for rows of the same provider). With the shipped selector (no API) the panel returns to provider grouping with balances on the group headers, matching that selector. The API only supplies ordering/display; ticking, sliders and the write queue stay in this plugin.
- slot declarations are exclusive: a replacement cannot render the shipped seat's `conversation.input.model.options` child slot. `dsh-model-family-picker` therefore declares its own `dsh-model-family-picker.options` / `.pane` child slots, and this plugin registers the same panel into both options slots. With the shipped selector the original slot is used; with the family picker the panel renders below the 模型 / 推理等级 rows (the bottom of the root menu), with whole-row ticks, real sliders, search, orphan rows and the write queue unchanged;
- **known limitation** (caused by the family picker's override, not by this plugin): it currently does not render the built-in `agent-team` entry and settings pane. If you need Agent Team too, temporarily disable `dsh-model-family-picker` or add that entry to the family picker.

## Implementation and data

- **Route**: `createCrewAdapter` registers `model-crew/mixed`; the provider group and the selectable row are both 「混合模型」 (the trigger then shows 「混合模型」); `stream` forwards only to the chief (or the empty-roster fallback), where the seat effort wins and a request-level effort fills in; an effort the target does not offer degrades to the model default or is dropped and never leaks to the target; `prepareCall` binds metadata and dispatch as the runtime requires.
- **Metadata**: `resolveModel` advertises identity + `context` (taken from the deployment default / remembered real default / fallback real model; 262144 when none resolves) + `inputModalities: ['text', 'image']` (always advertised, **not** copied from the default); it does **not** advertise `reasoning` (so the composer's global effort control stays hidden and the per-model sliders own effort), and it does not copy `defaultMaxTokens`/`systemPromptUpdate`/`toolUpdate` from the default. `imageRequestTarget` delegates to the deployment default / remembered real default and returns `{ width, height, maxImageBytes, imageTargetBytes }`, falling back to an identity projection with every field present; `imageRequestPricing` delegates the same way; `providerRetryPolicy` returns `undefined` (normal default retry).
- **Images**: because the route advertises `inputModalities: ['text', 'image']`, the hard gates for `read_image`, office rendering and CUA pass under the mixed route (**image admission is not limited by the chief**); images enter the mixed route — an image-capable chief receives them, while a text-only chief gets placeholders projected by the inner target from its own model facts. `imageRequestTarget`/`imageRequestPricing` still come from the deployment default / remembered real default and only affect image sizing/CUA and token metering.
- **Startup**: `apply` first reads `agentDefaultModel.currentSelection()`; a real model is remembered (seeded, in-process `WeakMap`). When the default is `model-crew/mixed` and this process has no remembered real default yet, the `whenLlm` callback warms `fallbackRealTarget(ctx)` once (`fallbackFlights` single-flight, shared with the first request; failures are silent and a later request retries/errors). The route self-check only calls `listModels` + `resolveModelInfo` for `model-crew/mixed`; it does **not** enumerate other providers. `llm` is injected via `ctx.inject(['llm'])`, so a late service still registers; startup failures only `warn`, readiness logs `info`.
- **Prompt section**: `tool:crew`, order `TOOL_SUBAGENT + 10` (2810 when unavailable), `interpolate: false`; computed from the caller's Session; empty for subagents, restricted tooling and an empty roster; contains the chief, strengths/weaknesses, the 12-dimension routing table and how to work.
- **Data**: the roster lives only in this profile's settings document (this plugin entry's `sessions`). Requests a ticked model runs carry that model's provider, model and reasoning effort, so cost and data follow those providers; balance reads go through the account service or the relay; nothing else is sent anywhere, and there is no extra telemetry.

## Performance

- Catalog: module-level cache (30 s TTL) + single-flight; reopening the menu paints cached data at once; a stale refresh runs in the background and **never clears** the rows already on screen (no flicker; sliders stay mounted while the stop list/names are unchanged and only remount when they change); a first empty result is re-read up to 2 times after 1.2 s; failures keep the old list with a hint / “Reload”; partial provider failures show a non-blocking warning and leave other groups alone; all three notes (error/stale/partial) offer the retry button; the catalog excludes the `model-crew` pseudo group and non-chat models.
- Search is local filtering; hiding/clearing it resets the query and never re-reads the catalog; `/` only focuses the search box from inside the panel (conditions under “How to use”); the orphan group is not filtered by search.
- Balances: 60 s cache, per-provider de-duplication, failures cool down for one TTL; the account balance resolves its optional account face lazily through `ctx.get('remote.account')` (no `remote.account` injection); WorkBuddy credits come through the same relay already converted to CNY (`¥18.75`, per row in the family view).
- Writes: single-flight merging, no UI lock, no slider remount (a save only updates the effort value); queued writes keep draining after `detach`.
- Sliders: under the same stop list + `label` + `disabled` a row mounts once; effort/`activeId`, group name and model name go through `update`; changes to the stop list, `label` or `disabled` remount it to keep the display correct.

## Keyboard and accessibility

- A model row is a real `<button type="button" role="switch">`; `aria-checked` reflects the tick. `aria-label` is “Include in mix: <model>” when unticked, “Remove from mix: <model>” when ticked but the model advertises 0 or 1 stop (no level named), and “Remove from mix: <model> (current reasoning effort: <level>)” when ticked and the model advertises multiple stops. `aria-keyshortcuts` lists `ArrowLeft ArrowRight` only on a ticked multi-stop row; `focus-visible` styling is present. An orphan row in the 「已不在当前目录」 group is also a `role="switch"` with `aria-checked=true` and `aria-label` “Remove from mix: <model id>”; clicking removes it. When an orphan row owns focus, removing it first parks focus on the search box, another focusable row or the panel container so focus never drops to `<body>` and lets the Host close the menu.
- `↑`/`↓` move focus between rows in the root menu (Host behaviour; rows do not intercept). `Enter` or `Tab` activates the focused row (a row toggles its tick; a retry button reloads; this is the Host menu's settle key, and native button activation also arrives as a click). `←`/`→` step a ticked multi-stop row (clamped). `Escape` closes the menu (Host behaviour).
- Search: with focus inside the panel, `/` (no Ctrl/Meta/Alt, not in a text input/editable region, not during IME composition) focuses the search box; `↑`/`↓` inside the box stay with the box (they do not bubble to the Host's row-focus walk), while `Escape`/`Tab` still reach the Host. The search input carries the `title`/`aria-description` “Press / to focus search” and `aria-keyshortcuts="/"`.
- Retry buttons are `role="menuitem"` buttons, reachable and activatable through the Host menu's `↑`/`↓` and `Tab`; the catalog error, stale-refresh and partial-failure notes all carry one.
- The slider itself takes mouse/touch drags or track clicks; keyboard stepping goes through the row's `←`/`→` (the slider sits below the Host's Tab-row rule; the row keys are the keyboard path). The inline slider never steals the wheel.
- Controls are disabled when read-only (`snapshot.status === 'ready'` and `snapshot.writable !== true`, with “Read-only” shown) or unavailable (`snapshot.status === 'unavailable'`, with the unavailable note shown); while a config load is in progress “Loading…” appears and controls are locked (a catalog load also shows “Loading…”, with no rows to operate yet).

## Real slider patch and upgrades

The inline mount API is provided by `dsh-codex-effort-slider@1.9.0` and is fixed in:

- `~/.dsh/local-packages/dsh-codex-effort-slider/lib/client.js`
- `~/.dsh/profiles/desktop/node_modules/dsh-codex-effort-slider/lib/client.js` (a byte-identical copy)

(`~` is the user's home directory; on this machine the actual location is under `C:\Users\pyy31\...`, i.e. `~/.dsh`.)

Changes: `window.__dshCodexEffortSlider` exposes `version`, `mount` and `CodexEffortSlider`; `mount(el, { state, disabled, label, onChange })` returns a disposer carrying `.update(state)`; the inline `title`/`aria-label` use `label` (e.g. `GLM-5.3 推理等级：High（←/→ 调档位） · v1.9.0`) and the inline title no longer mentions the wheel or `↑↓`; the main slider behaviour is unchanged; the pre-change backup is `client.js.bak-pre-model-crew-api`.

`test/codex-api.test.mjs` statically checks that the two copies are byte-identical, the API shape, `label` forwarding, the inline title text and the main-mode wiring; it fails when the patch is lost or the copies differ (when the slider is not installed on this machine it prints `skip` and exits 0).

**After upgrading `dsh-codex-effort-slider`**: rerun `node test/codex-api.test.mjs`; if it fails, reapply the same inline-mount patch to the new `lib/client.js`, sync the profile copy and rerun. Upgrading this plugin never overwrites the codex slider.

## Limitations

- **The main conversation still runs on one real model (the chief)**; mixing delegates subtasks to the other ticked models instead of turning the session into a per-request router; subagent sessions do not take part in the mix and `crew_*` is refused. Adaptive provider routing is a separate, per-variant fallback layer across the same model type and applies to all routed requests (including the chief and the mixed route's inner calls).
- **The deployment default is rewritten**: selecting 混合模型, like selecting any other model, saves the mixed route as the deployment default; the plugin remembers the last real default only **in-process** (`WeakMap`), so a restart clears it and the original default name is not kept — an empty roster then falls back to the catalog (`deepseek-account` / `deepseek-flash` first). To keep the original default, set the deployment default back to that real model.
- **Context metadata is borrowed from the default**: the mixed route's context window comes from the deployment default / remembered real default / fallback real model and cannot know the chief per conversation; when mixed models differ widely in context window, compaction thresholds may not match the actual chief. Set the deployment default close to the chief.
- **Image sizing/metering comes from the default**: `read_image`, office rendering and CUA work under the mixed route and image admission is not limited by the chief (see “Implementation and data”), but `imageRequestTarget`/`imageRequestPricing` still come from the deployment default / remembered real default and only affect image sizing/CUA and token metering, which may not match the actual chief.
- **History and events**: history records the source as `model-crew/mixed`; cross-provider reasoning replay is stripped/downgraded by DSH; compaction and usage aggregate under the mixed route; one mixed request passes through an inner `llm/stream` layer (listeners may see both the inner and outer event). For adaptive routing, a failed attempt before any output is invisible to the caller; the failed provider's usage/error chunk is dropped and only the successful attempt's chunks are yielded. The `llm/stream` waterfall still sees the forward to the fallback provider with the routed-options marker (`Symbol.for('dsh-model-crew.routed')`), so listeners can tell the outer request from the internal retry.
- **Group order**: the 「混合模型」 provider group currently sits last because of adapter registration order (DSH core only pins DeepSeek account/official first); saving other provider settings triggers a route rebuild that may change that order; the in-menu selection section is always last (`order: 100`).
- **Non-chat hiding is a heuristic**: it uses the id regex `embedding|rerank|moderation|whisper|tts|transcri`; a chat model whose id contains those words is hidden from the selectable list too, and a non-chat model that does not match may still show; Host configuration is not changed. Ticked models that are hidden or no longer in the catalog appear under the 「已不在当前目录」 group and can be removed with a whole-row click (never stuck ticked); orphan rows have no slider and cannot change effort — remove them, or re-tick them if the model returns to the catalog. The routing Settings page, the picker and the roster panel all apply the same hidden-model list; the router itself works from the live provider catalogs, so a provider hidden only in the browser can still be appended by the host as a last-resort fallback when it offers the variant.
- **The capability table is a heuristic**: the 12-dimension scores/strengths are compiled from public benchmarks (Nov–Dec 2026); unlisted models get a neutral 3. It only informs delegation hints in `crew_list`/the prompt and **never affects chief selection** (the chief comes from the priority table alone).
- **Subagent dependency**: the profile must be able to start in-process `spawn` subagents (`crew_ask`/`crew_spawn` use the `spawn` backend through `ctx.subagents.startActivation`); when that backend is unavailable those two tools error while ticking, sliders and saving still work. Balances need the account service or the `dsh-account-balance-rows` relay.
- **UI languages and naming**: zh/en only, with the two dictionaries aligned on 42 keys (32 crew keys + 10 routing settings keys); the Host display names for the provider group and the selectable row are both 「混合模型」, Chinese in every UI language (no localisation hook), and the trigger also shows 「混合模型」; the panel title follows the UI language (「混合模型」 / “Model crew”); in the client dictionary both `mixLabel` and `mixRouteName` are “Model crew” in English (used in the inline slider's synthetic catalog state); tool results, errors and the prompt section are Chinese, and tool descriptions are English. The new Settings → Model routing page is labelled through the same dictionaries (`routingTitle` etc., zh 「模型路由」 / en “Model routing”).
- **Field normalisation**: unknown/extra fields are normalised away; clearing a conversation's last model removes its entry; no sessionId means no write.
- `index.js.broken` and `index.js.mojibake` are old-version archives only, kept in `backup/`, not packaged and not loaded.

## Tests and backups

The offline suite needs no running Host and has seven files: the four required suites (`host` 259 checks + `client` 103 + `integration` 12 + `codex-api` 16) plus three optional suites (`family-picker` compatibility 8 checks, `family-picker-runtime` 10 checks, `routing` 36 checks), **444** total. `codex-api` skips when the codex slider is not installed (both copies missing → PASS with 0 checks; one copy missing → codex-api itself fails); `family-picker` and `family-picker-runtime` skip when `dsh-model-family-picker` is not installed. `node test/run-all.mjs` reports: 7 files / 7 passed / 0 failed, 444 checks / 0 failures, `RESULT: PASS`:

| File | Coverage | Checks |
|---|---|---|
| `test/host.test.mjs` | tool registration/arguments/Chinese messages, naming fallback to 混合模型, chief and priority, empty roster and default fallback, adapter metadata (`context`/`inputModalities`) and image/retry delegation, `stream` routing and effort degradation, `assertRoute`, cancellation and release, late `ctx.inject`, startup self-check (including the pseudo-default warm-up), prompt section | 259 |
| `test/client.test.mjs` | bundle/slot/inject registration, static regressions (menu stays open, old code gone, only expected controls install onClick inside the panel), i18n alignment, sessions/search/priority/balance/inlineMixState/orphanModels/familyViewOf/filterFamilies pure helpers, write-queue merging/conflict retry/lifecycle, catalog and balance caches (TTL/single-flight/empty retry/accountFace), component rendering (whole-row tick/slider/chief badge/`/` search shortcut/orphan group/three retry `menuitem`s/fallback select/synced family view with per-row balances/one-tap pick/two-tap clear/composer quick start and read-only guard), routing naming/variantRows/effectiveOrder/reorderRoute/normalizeRoutes/writeRouting/filterHiddenGroups/bridge publication, plus a static check for draggable rows, drag handlers, the grip, the drag hint and the arrow buttons | 103 |
| `test/integration.test.mjs` | both priority-table copies and chief agreement, naming fallback to 混合模型 and `inputModalities`, panel write → Host read/tool routing, chief change after unticking/clearing, fixable errors point at the 模型下拉 → 混合模型 hint, multi-session isolation, Chinese copy | 12 |
| `test/codex-api.test.mjs` | static checks for the codex slider patch (see above; skipped when not installed) | 16 |
| `test/family-picker.test.mjs` | optional: `dsh-model-family-picker` compatibility contract (child-slot declaration/render, 混合模型 family at the bottom and clean label, switch rows in the focus walk, `orderGroups` ordering API + collapse helpers, dual-slot registration and synced family view by this plugin; skipped when not installed) | 8 |
| `test/family-picker-runtime.test.mjs` | optional: loads the installed picker bundle and checks naming parity with the host router, variant collapse on/off, provider-order selection, variant-aware current-selection matching, model-type-only trigger label, hidden-model filtering through `orderGroups`, and the untouched 混合模型 family; skipped when not installed | 10 |
| `test/routing.test.mjs` | host routing: variant naming, failover policy (codes/statuses/messages, non-failover set), provider health cooldowns and reset parsing (including WorkBuddy 6004 reset times), live catalog projection (TTL, single-flight, failures, pseudo/non-chat exclusion), ordered candidates and default order, streaming fallback before/after output, abort/content-refusal, effort mapping, replay-state stripping on fallback, garbage/error-text detection with `ResponseGuard` buffering (JSON error envelope, bridge/upstream quota text, busy text, no false positives on normal prose/JSON), replay of the selected provider, EMPTY_RESPONSE fallback, marker spread survival and nested provider delegation through `AsyncLocalStorage`, `describeVariants`, volatile Config fields, and `apply` installing the waterfall/listeners | 36 |

`run-all.mjs` discovers `test/*.test.mjs` (the four required suites must be present; extra `*.test.mjs` files also run), anchors discovery to its own directory (any cwd works), and injects `ELECTRON_RUN_AS_NODE=1` into each child; it prints `RESULT: PASS` and exits 0 only when `failed === 0 && problems.length === 0` — a non-zero suite, exit 0 with `failures > 0` or no `checks: N failures: N` summary, a missing required suite, or any problem is a FAIL with exit 1:

```powershell
# a machine with a standalone Node: run from the plugin directory (use an absolute path from any other cwd)
node test/run-all.mjs

# no standalone node here (Electron-as-node DSH install; $env:DSH_NODE_EXECUTABLE is injected by DSH)
$env:ELECTRON_RUN_AS_NODE = '1'
& $env:DSH_NODE_EXECUTABLE test/run-all.mjs
```

`npm test` is equivalent to `node test/run-all.mjs` (`scripts.test` in `package.json`) and works directly with a normal Node install. `host.test.mjs` needs `@deepseek-ai/schemastery` to resolve; `node_modules/@deepseek-ai/schemastery` here links to the copy already in this profile (a fresh environment just runs `pnpm i`).

`backup/` holds old-version archives (`index.js.broken`, `index.js.mojibake`) and is not packaged or tested; `package.json` `files` lists runtime files only (`index.js`, `routing.js`, `client.js`, `cordis.patch.yml`, `locale/*.json`, `icon.svg`, `README.md`) and excludes `backup/` and `test/`.
