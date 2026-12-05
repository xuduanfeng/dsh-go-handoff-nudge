# 话题续接（topic-resume）

工作区里有 `topics/<slug>/` 时，本技能规定「怎么接着聊、怎么收尾」。它只放流程，事实永远在主题档案里。

## 开场：只读现状

- 用户说「继续 / 接着上次 / 我们之前聊的 X」时，先按话题名匹配 `topics/<slug>/`（看目录名与 `STATE.md` 标题），不要凭记忆作答。
- 只读 `topics/<slug>/STATE.md`（现状 + 时间线 + 未决），不重放历史归档；需要细节时再按需读 `log.md` 或 `refs/`。
- 引用旧结论时给出日期，并说明它是否仍成立。

## 收尾：只写增量（每会话一次）

1. 判断本轮是否产生可复用事实（新数据、判断变化、决策结论）。纯闲聊不落盘。
2. 工作区有 `topics/_tools/session-archive.mjs` 时按脚本走：
   - `node topics/_tools/session-archive.mjs entry --slug <slug> --text "一句话结论"`
   - `node topics/_tools/session-archive.mjs new --slug <slug> --date YYYY-MM-DD`
   - 定点改 `STATE.md` 受影响的节，不整篇重写。
3. 没有脚本时：在 `log.md` 末尾追加一行 `YYYY-MM-DD 一句话结论`，再定点改 `STATE.md`。
4. 每天至少 `git add -A && git commit -m "<slug>: <改了什么>"` 一次，不要求每轮提交。

## 纪律

- 一条事实一个家：因果主语属于哪个主题就写哪个主题；跨主题只放指针，不复制正文。
- 模板跟着内容走：时态型写时间线，结论型写「当前结论 + 置信度 + 复核日」，台账型写记录表。
- 单信源事实标 🟡，不进 `STATE.md` 的「现状」节；未决项留在「未决」节。
- 不替用户下结论；模型可以给判断，但把「已确认」与「推测」分开写。
