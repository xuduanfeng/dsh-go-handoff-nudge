/**
 * dsh-go-handoff-nudge —— 回合收尾的「知识沉淀」提示（host-only，无客户端）
 *
 * 目标：在 `agent/turn-stopping`（boundary 提交前 await）时，如果本回合做了
 * 不少工具调用、却没有把任何结论写进知识档案，就 steer 一条用户消息，提醒模型
 * 按本工作区的规则检查「这一轮有没有值得长期复用的知识」。
 *
 * 只做四件事：
 *   1. 从会话事件回读本回合的 tool/call（不依赖插件自己观察到的调用流，热载/恢复都不漏）；
 *   2. 判断有没有写入「事实路径」（topics/、.dsh/skills/、docs/、tools/、AGENTS.md、STATE.md）；
 *   3. 探测工作区的知识骨架（topics/ / AGENTS.md / .dsh/skills/），据此选提示文案；骨架缺失时
 *      至少不假装存在 topics/ 工具链（`HANDOFF_NUDGE_SKELETON=silent` 可整体静默）；
 *   4. 满足条件时 `agent.steer(...)`，让模型自己决定落不落、落在哪。
 *
 * 每会话最多提示一次；子代理不提示；被 cancel 的回合不提示；纯问答（调用 < 3）不提示。
 * 判据只保证「别忘了看一眼」，不替模型判断内容价值——误报时模型回一句「无需沉淀」即可。
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-go-handoff-nudge'

/** 只订阅事件，不需要注入任何服务 */
// 需要 skills 服务：用于注册随包 topic-resume 技能。
export const inject = ['skills']

const rawMin = Number(process.env.HANDOFF_NUDGE_MIN_CALLS || 3)
const MIN_CALLS = Number.isFinite(rawMin) && rawMin >= 1 ? Math.floor(rawMin) : 3
/** 交接提示去重：命中后 TTL（小时）内不再提示（默认 2h；0=关闭 TTL，回到每回合可提示） */
const rawTtl = Number(process.env.HANDOFF_NUDGE_TTL_HOURS ?? 2)
const TTL_MS = (Number.isFinite(rawTtl) && rawTtl >= 0 ? rawTtl : 2) * 3600 * 1000
const ENABLED = process.env.HANDOFF_NUDGE !== '0'
const DEBUG = process.env.HANDOFF_NUDGE_DEBUG === '1'
// 骨架缺失时是否静默（默认给「骨架缺失」版提示，说明落地方式由用户自己定）
const SKELETON_SILENT = String(process.env.HANDOFF_NUDGE_SKELETON || '').toLowerCase() === 'silent'
const LOG_MAX = 4 * 1024 * 1024

/**
 * 「事实路径」：写进这些地方，说明本轮已经把知识落了盘。
 * 手机工作区的长期资产在 topics/（主题档案）、.dsh/skills/（技能）、
 * docs/（机制文档）、tools/（可复用脚本）、AGENTS.md（规则）；
 * research/、analysis/ 为电脑端工作区布局，同一份代码两边跑时一并认。
 * 不含 tmp/、DSH-Go/（交付物）、import/（迁移中间物）。
 * 0.2.1：`AGENTS.md.bak` 这类备份不算落盘，故 `.md` 后加边界断言。
 *
 * 0.2.4：判据改由工作区 `tools/layout-rules.json` 的 `factPaths` 决定（与 layout-guard 同源），
 * 缺文件或没配 `factPaths` 时回落到下面这份默认表。两套白名单漂移就是靠这条消除的：
 * A 类「认的落点」与 B 类「允许的根目录」从此读同一份工作区配置。
 *
 * 0.2.5：去重由「每会话一次」改为 TTL（默认 2h，`HANDOFF_NUDGE_TTL_HOURS` 可调），
 * 长会话里过期后仍可再提醒；同一回合仍只提示一次。
 */
const DEFAULT_FACT_PATHS = ['topics', 'docs', 'skills', 'tools', 'research', 'analysis']
const RULES_REL = 'tools/layout-rules.json'
const factCache = new Map() // 工作区绝对路径 -> { mtimeMs, paths, re, reShell }

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** 读工作区 factPaths（按 mtime 缓存）；返回该工作区可用的两条判据正则。 */
export function factPathsOf(cwd) {
  const base = cwd || process.cwd()
  const file = join(base, RULES_REL)
  let mtimeMs = -1
  try { mtimeMs = statSync(file).mtimeMs } catch { /* 无 rules 文件：用默认表 */ }
  const hit = factCache.get(base)
  if (hit && hit.mtimeMs === mtimeMs) return hit
  let paths = DEFAULT_FACT_PATHS
  if (mtimeMs >= 0) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      const arr = Array.isArray(raw?.factPaths)
        ? raw.factPaths.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().replace(/^[./]+|[./]+$/g, ''))
        : []
      if (arr.length) paths = [...new Set(arr)]
    } catch { /* 解析失败沿用默认表，不让规则文件写坏把提示整条打死 */ }
  }
  const alt = paths.map(escapeRe).join('|')
  const entry = {
    mtimeMs,
    paths,
    re: new RegExp(`(^|[\\\\/])(?:${alt})[\\\\/]|(?:^|[\\\\/])(?:STATE|AGENTS)\\.md(?![A-Za-z0-9._\\\\/-])`, 'i'),
    reShell: new RegExp(`(?:^|[^A-Za-z0-9._-])(?:${alt})[\\\\/]|(?:^|[^A-Za-z0-9._-])(?:STATE|AGENTS)\\.md(?![A-Za-z0-9._\\\\/-])`, 'i'),
  }
  factCache.set(base, entry)
  return entry
}
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch', 'ops_apply_patch'])
// apply_patch 的唯一入参是补丁全文（官方 schema 只有 input），目标路径只写在文本里：
//   *** Add File: docs/x.md / *** Update File: ... / *** Move to: ...
// 不解析这段，用 apply_patch 写 topics/ 或 docs/ 会被判成「没落盘」（0.2.1 修）。
const PATCH_FILE = /^\*\*\* (?:Add|Update) File: (.+)$/gm
const PATCH_MOVE = /^\*\*\* Move to: (.+)$/gm
// 手机端主要是 bash；保留电脑端工具名，方便同一份代码两边跑。
const SHELL_TOOLS = new Set(['bash', 'ops_bash', 'wsl_exec', 'docker_exec', 'docker_py', 'docker_script', 'pwsh'])
// shell 类工具也能写文件：heredoc 重定向、sed -i、node -e、python -c。
// 判定取合取式——同一段命令里既有事实路径、又有明确写动作，才算「已落盘」。
// 0.2.1 修（对齐电脑端 2026-12-05 的两条误报）：
//   - open 的 mode 由只认 'w' 扩到 w|a|x|r+（python open(...,'a') 追加曾被漏判）；
//   - 补 appendFile( / writeFile(（此前只认 …Sync 版本）；
//   - 参数窗口 60 → 200 字符：手机绝对路径（/data/storage/el2/base/files/…）很长，60 不够；
//   - io.open 也必须写模式才算（此前任何 io.open( 都算写，会把只读误判成已落盘）。
const SHELL_WRITE_HINT = /(?:>>?\s*\S|\btee\b|\bsed\s+-i\b|writeFileSync|appendFileSync|\bappendFile\b|\bwriteFile\b|io\.open\([^\n]{0,200},\s*(?:mode\s*=\s*)?['"](?:w|a|x|r\+)|\bopen\s*\([^\n]{0,200},\s*(?:mode\s*=\s*)?['"](?:w|a|x|r\+)|\bcp\b|\bmv\b|\binstall\s+-m\b|cat\s*>|session-archive\.mjs)/i
const SHELL_TEXT_FIELDS = ['command', 'script', 'code', 'patch', 'content']

const NUDGE_TEXT = [
  '[沉淀提示 · 自动]',
  '本回合有工具调用，但没有把结论写进任何知识档案。',
  '如果本轮产出了可复用的知识（结论 / 数据锚点 / 方法或参数 / 踩过的坑 / 未决问题），请在收尾前落一条：',
  '1) 已有主题：先读 `topics/<slug>/STATE.md`，按 `topics/README.md` 的「四条纪律」定点改 STATE；再跑',
  '   `node topics/_tools/session-archive.mjs --slug <slug> entry --text "<本轮增量一行>"`',
  '   `node topics/_tools/session-archive.mjs --slug <slug> new --date <今天>`（幂等）',
  '2) 新主题：建 `topics/<slug>/`（STATE.md + log.md），再按上面两条落档。',
  '3) 可复用的流程/方法 → `.dsh/skills/<slug>/SKILL.md`；可复用脚本 → `tools/`；长期规则 → `AGENTS.md` 或 `docs/`。',
  '不确定落点就先读 `topics/README.md` 的「归属三问」。',
  '不要为了应付提示新建空档案：纯闲聊、只查了一次资料、没有新信息，就回一句「无需沉淀」并结束本轮。',
].join('\n')

/**
 * 工作区知识骨架：决定用哪套提示文案。
 *   topics —— 有 topics/ 目录：按主题档案（STATE.md + `topics/_tools/session-archive.mjs`）落档；
 *   rules  —— 没有 topics/，但有 AGENTS.md 或 .dsh/skills/：按本工作区自己的规则落档；
 *   none   —— 三者都没有：提示里不硬点 topics 工具链，落地方式交给模型/用户。
 * docs/ 太常见（几乎每个仓库都有），单独不作锚点。
 */
export function detectSkeleton(cwd) {
  const probe = (rel, wantDir) => {
    if (!cwd) return false
    try {
      const st = statSync(join(cwd, rel))
      return wantDir ? st.isDirectory() : st.isFile()
    } catch { return false }
  }
  if (probe('topics', true)) return 'topics'
  if (probe('AGENTS.md', false) || probe(join('.dsh', 'skills'), true)) return 'rules'
  return 'none'
}

const NUDGE_TEXT_RULES = [
  '[沉淀提示 · 自动]',
  '本回合有工具调用，但没有把结论写进任何知识档案。',
  '本工作区没有 topics/ 主题档案，按其自己的档案规则落：AGENTS.md 的规则、docs/ 的机制文档、.dsh/skills/ 下的 SKILL.md。',
  '如果本轮产出了可复用的知识（结论 / 数据锚点 / 方法或参数 / 踩过的坑 / 未决问题），收尾前落一条；想改用主题档案的话，可先建 `topics/README.md` 与 `topics/<slug>/STATE.md`。',
  '不要为了应付提示新建空档案：纯闲聊、只查了一次资料、没有新信息，就回一句「无需沉淀」并结束本轮。',
].join('\n')

const NUDGE_TEXT_NOSKELETON = [
  '[沉淀提示 · 自动]',
  '本回合有工具调用，但没有把结论写进任何知识档案。',
  '另外这个工作区还没有知识骨架（没有 topics/、AGENTS.md、.dsh/skills/）。提示只是「别忘了看一眼」，落地方式由你定：',
  '1) 想用主题档案：先建 `topics/README.md`（写清归属规则）与 `topics/<slug>/STATE.md` 起手，之后按它落档；',
  '2) 已有自己的笔记/文档规则：按那套规则落，不必新建 topics/；',
  '3) 本轮确实没有长期价值：回一句「无需沉淀」并结束本轮。',
  '不要为了应付提示新建空档案。',
].join('\n')

// ---- 随包技能：topic-resume ----
// rank 600 = bundled 档，不会抢工作区自己的 .dsh/skills/topic-resume（项目级 rank 100）；
// 只有工作区没有同名技能时才生效，作为「新工作区起手」的默认流程。
const SKILL_NAME = 'topic-resume'
const SKILL_DESCRIPTION = '续接或收尾一个已有长期话题：开场只读 topics/<slug>/STATE.md 的现状，收尾按增量追加 log.md 并定点更新 STATE.md。用户说「继续这个话题 / 接着上次 / 我们之前聊的 X」，或对话涉及已存在的主题目录时使用。'
const SKILL_BODY_URL = new URL('../assets/topic-resume.md', import.meta.url)
const SKILL_RESOURCE_BASE = Object.freeze({
  kind: 'directory',
  path: fileURLToPath(new URL('../assets/', import.meta.url)),
})
const SKILL_CANDIDATE = Object.freeze({
  name: SKILL_NAME,
  description: SKILL_DESCRIPTION,
  invocation: Object.freeze({ modelInvocable: true, userInvocable: true }),
  provider: name,
  source: 'bundled',
  resourceBase: SKILL_RESOURCE_BASE,
  rank: 600,
  locator: SKILL_BODY_URL,
})

const SKILL_PROVIDER = {
  name,
  list: () => Promise.resolve([SKILL_CANDIDATE]),
  async get(_candidate) {
    return {
      name: SKILL_NAME,
      description: SKILL_DESCRIPTION,
      invocation: SKILL_CANDIDATE.invocation,
      provider: SKILL_CANDIDATE.provider,
      source: SKILL_CANDIDATE.source,
      resourceBase: SKILL_RESOURCE_BASE,
      content: await readFile(SKILL_BODY_URL, 'utf8'),
    }
  },
}

const brand = (s) => s
const userMessage = (text) => Object.freeze({
  id: brand(randomUUID()),
  role: 'user',
  content: Object.freeze([Object.freeze({ type: 'text', text })]),
  source: Object.freeze({ kind: 'user' }),
})

function snippet(s, n = 80) {
  const one = String(s || '').replace(/\s+/g, ' ').trim()
  return one.length > n ? one.slice(0, n) + '…' : one
}

/** 本回合的工具调用；读不到就返回空，绝不抛错 */
export function turnCalls(session, turn) {
  const out = []
  if (!session || typeof session.ownEvents !== 'function') return out
  const t = Number(turn)
  if (!Number.isFinite(t)) return out
  let events
  try { events = session.ownEvents() } catch { return out }
  for (const ev of events) {
    if (!ev || ev.type !== 'tool/call') continue
    const d = ev.data
    if (!d || Number(d.turn) !== t) continue
    out.push({ name: String(d.name || ''), args: d.arguments })
  }
  return out
}

function parseArgs(raw) {
  if (typeof raw === 'object' && raw !== null) return raw
  if (typeof raw !== 'string') return null
  try { return JSON.parse(raw) } catch { return null }
}

export function isFactWrite(name, rawArgs, cwd) {
  const args = parseArgs(rawArgs)
  if (!args) return false
  const { re, reShell } = factPathsOf(cwd)
  if (WRITE_TOOLS.has(name)) {
    const p = String(args.path ?? args.file_path ?? args.filePath ?? args.target ?? '')
    if (re.test(p)) return true
    // 没有独立 path 参数时，解析 apply_patch 的补丁文本（只认 Add/Update/Move，不认 Delete）
    if (!p) {
      const patch = typeof args.input === 'string' ? args.input
        : typeof args.patch === 'string' ? args.patch : ''
      if (patch) {
        for (const rx of [PATCH_FILE, PATCH_MOVE]) {
          rx.lastIndex = 0
          let m
          while ((m = rx.exec(patch))) {
            if (re.test(m[1].trim())) return true
          }
        }
      }
    }
    return false
  }
  if (SHELL_TOOLS.has(name)) {
    const text = SHELL_TEXT_FIELDS.map((k) => (typeof args[k] === 'string' ? args[k] : '')).join('\n').trim()
    if (!text || !reShell.test(text)) return false
    return SHELL_WRITE_HINT.test(text)
  }
  return false
}

/** 本回合最后一条带文字的 assistant 消息 */
export function turnText(session, turn) {
  if (!session || typeof session.ownEvents !== 'function') return ''
  const t = Number(turn)
  if (!Number.isFinite(t)) return ''
  let last = ''
  let events
  try { events = session.ownEvents() } catch { return '' }
  for (const ev of events) {
    if (!ev || ev.type !== 'assistant/message') continue
    const d = ev.data
    if (!d || Number(d.turn) !== t) continue
    const content = d.message?.content
    if (typeof content === 'string') {
      if (content.trim()) last = content
      continue
    }
    if (!Array.isArray(content)) continue
    const parts = content.filter((b) => b && b.type === 'text' && b.text)
    if (parts.length) last = parts.map((b) => b.text).join('\n')
  }
  return last
}

// ── 日志：宿主不保留插件 stderr，自己落到会话工作区（$DSH_HOME 在手机上是只读挂载）──
let logWrites = 0
function logFor(cwd, line) {
  const bases = [...new Set([cwd, process.cwd()].filter(Boolean))]
  for (const base of bases) {
    try {
      const dir = join(base, '.dsh', 'logs')
      mkdirSync(dir, { recursive: true })
      const file = join(dir, 'handoff-nudge.log')
      if (++logWrites % 100 === 0) {
        try { if (statSync(file).size > LOG_MAX) writeFileSync(file, '') } catch { /* 首次写 */ }
      }
      appendFileSync(file, `${new Date().toISOString()} ${line}\n`)
      return
    } catch { /* 换下一个 base */ }
  }
}

export function apply(ctx) {
  /** sessionId -> { nudgedUntil, lastNudgeTurn, lastFired } */
  const state = new Map()
  const disposers = []

  // 注册随包技能；skills 服务异常时只是没有技能，不影响下面的提示逻辑。
  try {
    const disposeSkill = ctx.skills.registerProvider(() => SKILL_PROVIDER)
    if (typeof disposeSkill === 'function') disposers.push(disposeSkill)
  } catch (e) {
    try { logFor(process.cwd(), `skills-register-error ${snippet(e?.message || e, 200)}`) } catch { /* 忽略 */ }
  }

  const nudgedOf = (agent) => {
    const sid = agent?.session?.id
    if (!sid) return null
    const key = String(sid)
    let st = state.get(key)
    if (!st) {
      st = { nudgedUntil: 0, lastNudgeTurn: null, lastFired: null }
      state.set(key, st)
    }
    return st
  }

  disposers.push(ctx.on('agent/turn-stopping', async ({ agent, turn, signal } = {}) => {
    const sid = String(agent?.session?.id || '')
    const cwd = agent?.session?.header?.cwd || agent?.session?.cwd || process.cwd()
    const tag = `sid=${sid ? sid.slice(0, 22) : '?'} turn=${turn}`
    const skip = (reason) => { if (DEBUG) logFor(cwd, `skip reason=${reason} ${tag}`) }
    try {
      if (!ENABLED) return skip('disabled')
      // 手机端「停止键」很常用：被 cancel 的回合不再追着让模型落盘。
      if (signal?.aborted) return skip('aborted')
      const st = nudgedOf(agent)
      if (!st) return skip('no-session')
      const depth = agent?.session?.header?.delegationDepth ?? 0
      if (depth > 0) return skip('subagent')
      const t = Number(turn)
      if (!Number.isFinite(t)) return skip('bad-turn')

      // 结算上一次提示：模型有没有真的写文件 / 有没有明确说无需沉淀
      if (st.lastFired) {
        const lf = st.lastFired
        const since = turnCalls(agent.session, lf.turn)
        const replied = turnText(agent.session, lf.turn)
        const outcome = since.some((c) => isFactWrite(c.name, c.args, cwd)) ? 'file'
          : /无需沉淀|不需要沉淀|无需落盘/.test(replied) ? 'declined'
          : replied ? 'text-only' : 'silent'
        logFor(cwd, `response rule=${lf.rule} sid=${sid.slice(0, 22)} turn=${lf.turn} outcome=${outcome} text=${JSON.stringify(snippet(replied, 120))}`)
        st.lastFired = null
      }

      // 去重：TTL 窗口内不重复（默认 2h，过期可再提醒）；同一回合最多一次
      if (Date.now() < st.nudgedUntil) return skip('dedupe-ttl')
      if (st.lastNudgeTurn === t) return skip('same-turn')
      const calls = turnCalls(agent.session, t)
      if (calls.length < MIN_CALLS) return skip('few-calls')
      if (calls.some((c) => isFactWrite(c.name, c.args, cwd))) return skip('fact-write')
      const text = turnText(agent.session, t)
      if (!text.trim()) return skip('no-text')
      if (typeof agent.steer !== 'function') return skip('no-steer')

      // 骨架决定文案：有 topics/ 用主题档案那套；只有 AGENTS.md / .dsh/skills/ 用通用那套；
      // 三者都没有时给「骨架缺失」版（可选整体静默）。
      const skeleton = detectSkeleton(cwd)
      if (skeleton === 'none' && SKELETON_SILENT) return skip('no-skeleton')
      const rule = skeleton === 'topics' ? 'handoff' : skeleton === 'rules' ? 'handoff-rules' : 'no-skeleton'
      const body = skeleton === 'topics' ? NUDGE_TEXT : skeleton === 'rules' ? NUDGE_TEXT_RULES : NUDGE_TEXT_NOSKELETON

      st.nudgedUntil = Date.now() + TTL_MS
      st.lastNudgeTurn = t
      st.lastFired = { rule, turn: t }
      agent.steer(userMessage(body))
      logFor(cwd, `fired rule=${rule} ${tag} calls=${calls.length} skeleton=${skeleton} text=${JSON.stringify(snippet(text))}`)
    } catch (e) {
      logFor(cwd, `error ${tag} ${snippet(e?.stack || e?.message || e, 300)}`)
    }
  }))

  disposers.push(ctx.on('agent/disposed', ({ agent } = {}) => {
    const sid = agent?.session?.id
    if (sid) state.delete(String(sid))
  }))

  return () => {
    state.clear()
    for (const d of disposers) {
      try { d() } catch { /* 忽略 */ }
    }
  }
}

// 供离线测试使用（不参与运行时逻辑）
export const __test = { isFactWrite, factPathsOf, turnCalls, turnText, detectSkeleton, SKILL_CANDIDATE, SKILL_PROVIDER }
