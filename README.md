# dsh-go-handoff-nudge

回合收尾时的「知识沉淀」提示：如果一个回合做了不少工具调用、却没有把任何结论写进知识档案，就在 `agent/turn-stopping`（boundary 提交前）steer 一条用户消息，提醒模型按本工作区的规则判断「这一轮有没有值得长期复用的知识」。

- 每会话 TTL 2 小时内最多提示 **1 次**（`HANDOFF_NUDGE_TTL_HOURS` 可调，0=关闭）；纯问答（工具调用 < 3）不提示；已写过知识档案的回合不提示；子代理不提示；被「停止」取消的回合不提示。
- 只保证「别忘了看一眼」，不替模型判断内容价值。误报时模型回一句「无需沉淀」即可结束本轮。
- 会先探测工作区的知识骨架（`topics/`、`AGENTS.md`、`.dsh/skills/`），按探测结果选文案；三者都没有时给「骨架缺失」版，不假装存在 topics 工具链。
- host-only Cordis 插件，**无客户端、无原生 UI、无 HAP**；不依赖 shell 子进程。
- 随包附带一个 rank 600 的 `topic-resume` 技能（话题续接流程）；工作区有项目级同名技能时以项目级为准。

## 运行前提（知识骨架）

插件装上就能跑，但「往哪儿落档」依赖工作区已有的规则。每个回合收尾时按会话工作区探测三个锚点，决定提示文案：

| 探测结果 | 文案 |
|---|---|
| 有 `topics/` 目录 | 主题档案版：引导改 `topics/<slug>/STATE.md`、跑 `topics/_tools/session-archive.mjs` |
| 无 `topics/`，但有 `AGENTS.md` 或 `.dsh/skills/` | 通用版：按本工作区自己的规则落（AGENTS.md / docs / SKILL.md），不硬点 topics 工具链 |
| 三者都没有 | 骨架缺失版：说明还没有知识骨架，给出「先建 `topics/` 起手」与「按自己习惯落」两条路 |

`docs/` 不作为锚点（几乎每个仓库都有，单独出现不足以说明有知识体系）。骨架只影响**文案**，不改变触发判据；要彻底静默设 `HANDOFF_NUDGE_SKELETON=silent`。

## 随包技能（topic-resume）

插件同时向 `ctx.skills` 注册一个随包技能 `topic-resume`（rank 600，bundled 档）：

- 工作区有 `.dsh/skills/topic-resume`（项目级 rank 100）时**项目级优先**，本包技能不覆盖它；
- 工作区没有同名技能时，它给模型一份默认流程：开场只读 `topics/<slug>/STATE.md`，收尾按增量追加 `log.md`、定点改 `STATE.md`，一条事实一个家；
- 只放流程，不含事实，也不依赖 `tools/` 脚本；工作区没有 `topics/` 时自然用不到它。

技能正文在包内 `assets/topic-resume.md`，随包更新，不落盘到工作区。需要 dsh 内置 `skills` 服务（0.2.2-rc.x 均有）；插件声明了 `inject: ['skills']`。

## 判据

同时满足才提示：

1. 本回合 `tool/call` 次数 ≥ `HANDOFF_NUDGE_MIN_CALLS`（默认 3）；
2. 本回合没有任何「事实写入」：
   - 事实路径由工作区 `tools/layout-rules.json` 的 `factPaths` 决定（与 `dsh-go-layout-guard` 读同一份配置，默认 `topics|docs|skills|tools|research|analysis`），命中即算落盘；
   - `write` / `edit` 的路径命中事实路径，或文件名是 `STATE.md` / `AGENTS.md`；
   - `apply_patch` / `ops_apply_patch` 的补丁文本里 `*** Add File:` / `*** Update File:` / `*** Move to:` 命中上述路径（`*** Delete File:` 不算落盘）；
   - `bash` 命令里同时出现这些路径和明确写动作：`>`/`>>`、`tee`、`sed -i`、`writeFileSync`、`appendFile`、`writeFile`、`open(…,'w'|'a'|'x'|'r+')`、`io.open(…,写模式)`、`cp`/`mv`、`session-archive.mjs` 等；参数窗口 200 字符，手机长绝对路径也能读到 mode；
3. 本会话 2 小时内还没提示过（TTL）；
4. 不是子代理（`session.header.delegationDepth > 0`）；
5. 回合没有被 `signal.aborted` 取消；
6. 回合最后有 assistant 文字（空回合不提示）。

判定数据来自 `agent.session.ownEvents()` 里的 `tool/call` / `assistant/message`，不依赖插件自己观察到的调用流，所以热载、resume、压缩重建都不会漏掉回合开头的调用。

## 安装（npm）

这是 host-only 的 Cordis 插件，纯 JS、无安装脚本、无原生依赖。发布机（有 npm 的电脑）上：

```sh
tar -xzf dsh-go-handoff-nudge-0.2.2.tgz
cd package
npm publish
```

也可以直接在源码目录（有 `package.json` 的那层）执行 `npm publish`。包名
`dsh-go-handoff-nudge` 无 scope，默认 public；npm 按 `files` 只发布
`lib/`、`assets/`、`cordis.patch.yml`、`README.md`、`LICENSE`。

手机端安装（本机插件管理器只收注册表纯 JS 包，npm 包正好符合）：

```sh
dsh plugin --profile web add dsh-go-handoff-nudge
```

或在 App 的插件安装输入框填 `dsh-go-handoff-nudge@0.2.5`。装完**重启引擎**。

> **本地目录 / `.tgz` 不要走手机插件管理器**：会返回
> `[OHOS_PLUGIN_UNSUPPORTED] 鸿蒙本机仅支持注册表纯 JS 包……`；这台引擎也没有交互终端。
> 开发时可在装了 dsh 的机器上用 `dsh plugin --profile web add <dir>` 手动装本地目录验证。

## 开关

| 环境变量 | 作用 |
|---|---|
| `HANDOFF_NUDGE=0` | 整插件停用 |
| `HANDOFF_NUDGE_MIN_CALLS=5` | 改最小工具调用数（默认 3） |
| `HANDOFF_NUDGE_TTL_HOURS=0` | 去重窗口（默认 2 小时；0=每回合都可提示） |
| `HANDOFF_NUDGE_DEBUG=1` | 记 `skip` 行（跳过原因），用于量化误报 |
| `HANDOFF_NUDGE_SKELETON=silent` | 骨架缺失时整条静默（默认给「骨架缺失」版提示） |

手机 App 若不暴露环境变量，直接卸载插件即可关闭。

## 验证

1. 新开一个会话，做 3 次以上工具调用，但**不写** `topics/`、`.dsh/skills/`、`docs/`、`tools/`、`AGENTS.md`；
2. 让模型收尾，应看到一条 `[沉淀提示 · 自动]`；
3. 同一会话 2 小时（TTL）内再来一轮，不应再提示；
4. 看 `.dsh/logs/handoff-nudge.log`：`fired rule=handoff|handoff-rules|no-skeleton ...` 为触发（对应上表三档文案），`response ... outcome=file|declined|text-only|silent` 是上一次的结算；
5. 在一个空目录新开会话（无 `topics/`、`AGENTS.md`、`.dsh/skills/`），做 3 次以上工具调用后收尾，应看到「骨架缺失版」提示，且文案里不出现 `session-archive.mjs`；
6. 源码目录里跑 `node test/nudge.test.mjs`，离线用例应全过（npm 包不含 `test/`）。
7. 装好后（工作区没有项目级同名技能时）`available_skills` 应出现 `topic-resume`，`skill` 取到的正文含 `## 开场：只读现状`。

## 已知边界

- 每会话 **TTL 2 小时**内只提醒一次（过期后仍可再提醒）；同一回合最多一次。要更频繁可调 `HANDOFF_NUDGE_TTL_HOURS`。
- 去重表在进程内；引擎重启/切后台被冻结后可能再提醒一次，成本约 0.01 元。
- 判据只看「有没有写知识路径」，不判断内容价值；误报由模型自己裁决。
- `tools/layout-rules.json` 的 `factPaths` 写成非数组、空数组或 JSON 坏掉时，回落到内置默认表（`topics docs skills tools research analysis`），不会变成「什么都不算落盘」。
- 不识别「路径与写动作分散在两条命令」「路径来自变量」「`Path(p).open('w')` 这类 mode 是唯一参数的写法」的落盘，会多提醒一次，不会误报成没写。
