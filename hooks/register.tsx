import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Chat, Effort, Pick, Rec } from '../types'

const rec = atom({ plugin: 'model-advisor', key: 'rec' } as const, null)
const isThinking = atom({ plugin: 'model-advisor', key: 'isThinking' } as const, false)
const chat = atom({ plugin: 'model-advisor', key: 'chat' } as const, null)

// How long to wait after the last keystroke before asking Haiku.
const PAUSE_MS = 1200
// Drafts shorter than this get no suggestion.
const MIN_CHARS = 20

const MODELS: Record<string, { id: string; label: string }> = {
  haiku: { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
  sonnet: { id: 'claude-sonnet-5-6', label: 'Sonnet 5.6' },
  opus: { id: 'claude-opus-5-6', label: 'Opus 5.6' },
  fable: { id: 'claude-fable-5-2', label: 'Fable 5.2' },
}
const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']
// Cheapest first, so a higher number is a more capable model.
const TIERS = ['haiku', 'sonnet', 'opus', 'fable']

function tierOf(model: string): number {
  return TIERS.findIndex(t => model.includes(t))
}

/** The version in a model id as [major, minor], or null for a bare name like "opus". */
function versionOf(model: string): [number, number] | null {
  const m = model.match(/(?:haiku|sonnet|opus|fable)-(\d+)(?:-(\d{1,2})(?!\d))?/)
  return m ? [Number(m[1]), Number(m[2] ?? 0)] : null
}

/** True when the model is an earlier version of the one this mod suggests in its family. */
function isOlder(model: string): boolean {
  const current = versionOf(MODELS[TIERS[tierOf(model)] ?? '']?.id ?? '')
  const v = versionOf(model)
  if (!current || !v) return false
  return v[0] < current[0] || (v[0] === current[0] && v[1] < current[1])
}

/** The name to show, with the version actually in use (an older chat may be on Opus 5.5). */
function labelOf(model: string): string {
  const t = TIERS[tierOf(model)]
  if (!t) return model
  const v = versionOf(model)
  if (!v) return MODELS[t]?.label ?? model
  return `${t[0]!.toUpperCase()}${t.slice(1)} ${v[0]}${v[1] ? `.${v[1]}` : ''}`
}

/** What the row should offer: switch models, change effort only, or nothing. */
export type Advice =
  | { kind: 'switch'; pick: Pick; note: string }
  | { kind: 'effort'; pick: Pick; note: string }
  | { kind: 'fits'; pick: Pick; note: string }

/**
 * Once a chat has a model, it never suggests a cheaper one: only a more capable
 * model (a switch), or a different effort on the same model. A switch re-reads the
 * chat from scratch, so an upgrade is offered only when the task needs it.
 * A new chat, with no earlier turns, may still suggest a cheaper model, or the newer
 * version of the same one (Opus 5.5 to Opus 5.6); a chat under way keeps its version.
 */
export function decide(r: Rec, warmModel: string, last: Chat | null): Advice {
  const warm = { model: warmModel, label: labelOf(warmModel) }
  const tokens = last?.tokens ?? 0
  const sameModel = tierOf(r.model) === tierOf(warmModel)
  const isUpgrade = tierOf(r.model) > tierOf(warmModel)
  const asked: Pick = { model: r.model, label: r.label, effort: r.effort }
  const newChat = !last || tokens === 0
  if ((!sameModel && (isUpgrade || newChat)) || (newChat && sameModel && isOlder(warmModel))) {
    return { kind: 'switch', pick: asked, note: r.reason }
  }
  const stay: Pick = { ...warm, effort: r.effort }
  const why = sameModel ? r.reason : `staying on ${warm.label}, the model this chat uses`
  if (last?.effort === r.effort) return { kind: 'fits', pick: stay, note: why }
  return { kind: 'effort', pick: stay, note: why }
}

// OPTIONAL: replace the text below with one or two sentences about you and the work you use
// Claude for (for example: "a freelance designer who uses Claude for client emails and proposals").
// The more specific it is, the better the suggestions fit you. Left as is, the mod still works.
const ABOUT_YOU = `a general Claude Code user (no details provided), so judge only from the prompt itself.`

const SYSTEM = `You pick the Claude model and reasoning effort for a prompt someone is about to send to Claude Code. About them: ${ABOUT_YOU}

Goal: balance. Save money, but still use the best model and effort for the prompt. Pick the cheapest model that will do the job well. Spend more only when the task needs it.

Models, cheapest to most capable:
- haiku: quick questions, rewording or shortening text, one-line answers, simple lookups, renaming, formatting.
- sonnet: most everyday work. Emails, marketing copy, social posts, routine repeat tasks, simple file or sheet edits, summaries.
- opus: analysis and judgment. Reviews and recommendations, financial analysis, comparing data across several sources, planning, debugging, building or changing automations and mods, multi-step tasks.
- fable: the hardest, highest-stakes or longest work. Full account rebuilds, big multi-part projects, deep research reports, anything where a wrong answer is costly and the reasoning is long.

Effort: low (simple, clear), medium (normal, the usual starting point), high (careful reasoning, several steps), xhigh (long, hard, many steps), max (rare: only the hardest problems).

Reply with JSON only, no other text:
{"model":"haiku|sonnet|opus|fable","effort":"low|medium|high|xhigh|max","reason":"under 8 words, plain English, lowercase start"}`

function parse(text: string, forText: string): Rec | null {
  const m = text.match(/\{[\s\S]*\}/)
  if (!m) return null
  try {
    const j = JSON.parse(m[0]) as { model?: string; effort?: string; reason?: string }
    const model = MODELS[(j.model ?? '').toLowerCase()]
    const effort = EFFORTS.find(x => x === (j.effort ?? '').toLowerCase())
    if (!model || !effort) return null
    return {
      model: model.id,
      label: model.label,
      effort,
      reason: (j.reason ?? '').trim().slice(0, 60),
      forText,
    }
  } catch {
    return null
  }
}

let timer: { cancel: () => void } | undefined
let stop: AbortController | undefined
let lastAsked = ''

/** Asks Haiku for a model and effort for the draft; null when it can't say. */
async function suggest($: EngineInterface, text: string, signal: AbortSignal, timeoutMs: number) {
  const r = await $.model.complete(
    {
      model: 'haiku',
      system: [{ text: SYSTEM, cache: true }],
      prompt: `Prompt:\n"""\n${text.slice(0, 4000)}\n"""`,
      maxTokens: 120,
      effort: 'low',
      timeoutMs,
    },
    { signal },
  )
  recordUsage($, r.usage).catch(() => {})
  return r.isAnswered ? parse(r.text, text) : null
}

// Keeps a running total of the tokens this mod's Haiku checks use, one small file
// per chat per day, so the Monday note on the Team page can add them up.
type Usage = { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }
const used = { date: '', calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }

async function recordUsage($: EngineInterface, u: Usage) {
  const home = await $.env.get('HOME')
  if (!home) return
  const date = new Date(await $.clock.now()).toISOString().slice(0, 10)
  if (used.date !== date) Object.assign(used, { date, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
  used.calls += 1
  used.input += u.input_tokens
  used.output += u.output_tokens
  used.cacheRead += u.cache_read_input_tokens
  used.cacheWrite += u.cache_creation_input_tokens
  const session = await $.session.id()
  await $.fs.write(`${home}/.claude/mods/model-advisor-usage/${date}_${session}.json`, JSON.stringify(used))
}

async function ask($: EngineInterface, text: string) {
  stop?.abort()
  stop = new AbortController()
  const signal = stop.signal
  lastAsked = text
  await update($, isThinking, () => true)
  // Haiku first; the free word rules only if Haiku can't answer.
  const next = (await suggest($, text, signal, 8000)) ?? ruleSuggest(text)
  if (signal.aborted) return
  await update($, isThinking, () => false)
  await update($, rec, () => next)
}

// Free word rules, used only when Haiku can't answer: no model call, no tokens.
// Checked top to bottom; the first group with a matching word wins.
const RULES: ReadonlyArray<{ tier: string; words: readonly string[] }> = [
  {
    tier: 'fable',
    words: ['rebuild', 'overhaul', 'deep research', 'full audit', 'from scratch', 'entire account', 'whole account', 'comprehensive'],
  },
  {
    tier: 'opus',
    words: [
      'review', 'analyse', 'analyze', 'analysis', 'audit', 'plan', 'strategy', 'debug', 'investigate', 'why is', 'why does',
      'not working', "doesn't work", 'broken', 'error', 'fix the', 'build', 'mod', 'automation', 'script', 'code', 'compare',
      'profit', 'margin', 'campaign', 'bids', 'budget', 'optimise', 'optimize', 'recommend', 'restructure',
    ],
  },
  {
    tier: 'haiku',
    words: ['reword', 'rephrase', 'shorten', 'shorter', 'typo', 'spelling', 'grammar', 'translate', 'rename', 'format', 'yes or no', 'quick question'],
  },
  {
    tier: 'sonnet',
    words: ['write', 'draft', 'email', 'newsletter', 'product page', 'description', 'caption', 'post', 'summary', 'summarise', 'summarize', 'update', 'dcd', 'sync', 'log'],
  },
]
const CAREFUL = ['carefully', 'thorough', 'step by step', 'in detail', 'double check', 'double-check']

/** Picks a model and effort for a draft from its words and length alone. */
export function ruleSuggest(text: string): Rec {
  const t = text.toLowerCase()
  let tier = ''
  let word = ''
  for (const rule of RULES) {
    const hit = rule.words.find(w => t.includes(w))
    if (hit) {
      tier = rule.tier
      word = hit
      break
    }
  }
  if (!tier) tier = t.length < 80 ? 'haiku' : 'sonnet'
  const long = t.length > 600
  const careful = CAREFUL.some(w => t.includes(w))
  const effort: Effort =
    tier === 'haiku' ? 'low'
    : tier === 'sonnet' ? (long || careful ? 'medium' : 'low')
    : tier === 'opus' ? (long || careful ? 'high' : 'medium')
    : long ? 'xhigh' : 'high'
  const m = MODELS[tier]!
  const reason = word ? `mentions "${word}"` : t.length < 80 ? 'short, simple ask' : 'everyday task'
  return { model: m.id, label: m.label, effort, reason, forText: text }
}

/**
 * The first message of a new chat is sent before the mod can show anything, so
 * it is checked as it's sent. Returns the note to show when the message should be
 * held for a switch, or null to let it go. Holding happens once per chat at most.
 */
export function firstSendNote(r: Rec, model: string, effort: string | undefined): string | null {
  const sameModel = tierOf(r.model) === tierOf(model) && !isOlder(model)
  const sameEffort = effort === undefined || effort === r.effort
  if (sameModel && sameEffort) return null
  const now = effort ? `${labelOf(model)} · ${effort}` : labelOf(model)
  const why = r.reason ? ` (${r.reason})` : ''
  return `Suggested: ${r.label} · ${r.effort}${why}. Change the picker and send again, or send again to keep ${now}.`
}

// Whether this chat's first message has already been checked.
let firstChecked = false

async function onDraft($: EngineInterface, text: string) {
  timer?.cancel()
  const t = text.trim()
  if (t.length < MIN_CHARS || t.startsWith('/') || t.startsWith('!')) {
    stop?.abort()
    lastAsked = ''
    await update($, isThinking, () => false)
    if (t.length === 0) {
      await update($, rec, () => null)
    }
    return
  }
  if (t === lastAsked) return
  timer = $.clock.after(PAUSE_MS, () => {
    void ask($, t).catch(() => {})
  })
}

// The origins of a prompt a person typed: the terminal's box, and the desktop app's.
const TYPED_ORIGINS = ['composer', 'sdk', 'bridge']

async function checkFirstSend($: EngineInterface, text: string, origin: string): Promise<string | null> {
  if (firstChecked) return null
  firstChecked = true
  const t = text.trim()
  if (t.length < MIN_CHARS || t.startsWith('/') || t.startsWith('!')) return null
  // Only a message you typed: never a scheduled task, a notification or another
  // plugin's prompt, which nobody would be there to send again.
  if (!TYPED_ORIGINS.includes(origin)) return null
  if ((await $.env.get('CLAUDE_CODE_SESSION_ATTENDED')) !== '1' && origin !== 'composer') return null
  const earlier = await $.session.messages({ last: 1 })
  if ('deny' in earlier || earlier.length > 0) return null
  const r = await suggest($, t, new AbortController().signal, 6000)
  if (!r) return null
  const note = firstSendNote(r, await $.session.model(), await $.env.get('CLAUDE_EFFORT'))
  if (note) await update($, rec, () => r)
  return note
}

/**
 * After you answer one of Claude's questions, checks the model and effort once more
 * before it carries on. Returns text to hold the answer back (you chose to pause and
 * switch first), or null to let it go straight through.
 */
async function checkAfterAnswer($: EngineInterface, out: unknown): Promise<string | null> {
  const res = out as { answers?: Record<string, string>; response?: string; afkTimeoutMs?: number } | null
  if (!res || res.afkTimeoutMs !== undefined) return null
  const lines = Object.entries(res.answers ?? {}).map(([q, a]) => `${q} -> ${a}`)
  if (res.response) lines.push(`Typed: ${res.response}`)
  if (lines.length === 0) return null
  const text = `Claude asked the person a question partway through a task. Their answer decides the next step of that task.\n${lines.join('\n')}`
  const s = await suggest($, text, new AbortController().signal, 6000)
  if (!s) return null
  const last = await read($, chat)
  const model = last?.model ?? (await $.session.model())
  const advice = decide(s, model, last)
  if (advice.kind === 'fits') {
    $.ui.toast("Don't need to change")
    return null
  }
  const now = `${labelOf(model)}${last?.effort ? ` · ${last.effort}` : ''}`
  const target = advice.kind === 'effort' ? `${advice.pick.effort} effort` : `${advice.pick.label} · ${advice.pick.effort}`
  const keep = 'Keep going as is'
  const pause = 'Pause so I can switch'
  const choice = await $.ui.ask(`Suggested: ${target} (${advice.note}). You're on ${now}. Carry on?`, {
    options: [keep, pause],
    header: 'Model check',
  })
  if (choice !== pause) return null
  return `The user answered:\n${lines.join('\n')}\nThey paused before you carry on, to switch to ${target}. Do nothing else: reply with one short line saying you're waiting, then stop. When they say to continue, carry on using their answer above.`
}

export const register: Register = on => {
  // Mid-chat check: you pressed an option on one of Claude's questions.
  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    const r = await next(e)
    if (e.agentId !== undefined || 'deny' in r) return r
    try {
      const hold = await checkAfterAnswer($, r.result)
      if (hold) return { deny: hold }
    } catch {
      // Any problem in the check lets your answer through as normal.
    }
    return r
  })

  on('prompt.edit', async ($, e, next) => {
    const box = await next(e)
    onDraft($, box.text).catch(() => {})
    return box
  })

  on('prompt.change', async ($, e, next) => {
    const r = await next(e)
    onDraft($, e.text).catch(() => {})
    return r
  })

  // When the message goes out, clear the suggestion for the next draft.
  on('prompt.submit', async ($, e, next) => {
    timer?.cancel()
    stop?.abort()
    lastAsked = ''
    // Any problem in the check lets the message go as normal.
    const note = await checkFirstSend($, e.text, e.origin.kind).catch(() => null)
    try {
      await update($, isThinking, () => false)
      if (!note) await update($, rec, () => null)
    } catch {
      // Never hold up the message over the mod's own bookkeeping.
    }
    if (!note) return next(e)
    // Put the text back so it can be sent again with one press of Enter.
    const text = e.text
    $.clock.after(150, () => {
      $.prompt.fill({ text, mode: 'replace' }).catch(() => {})
    })
    return { drop: note }
  }).catch(($, e, next) => next(e))

  // Watches the main conversation only, to note the model, effort and chat size
  // each reply used. It never changes what is sent: you switch models yourself.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)
    const sent = e
    const result = yield* next(e)
    try {
      const u = result ? result.usage : null
      if (u) {
        const tokens = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens
        const effort = typeof sent.effort === 'string' ? sent.effort : null
        const now: Chat = { model: u.model || sent.model, effort, tokens }
        await update($, chat, () => now)
      }
    } catch {
      // Bookkeeping only; never affects the reply.
    }
    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || e.props.isWorking) return next(e)

    const r = await read($, rec)
    const thinking = await read($, isThinking)
    const { Box, Text } = $.ui.resolve(e)

    if (!r) {
      if (!thinking) return next(e)
      return (
        <Box>
          <Text dimColor>Choosing a model…</Text>
        </Box>
      )
    }

    const last = await read($, chat)
    const advice = decide(r, last?.model ?? (await $.session.model()), last)
    const { pick: chosen, note } = advice

    // Suggestion only: you change the model and effort yourself in the picker.
    if (advice.kind === 'fits') {
      return (
        <Box>
          <Text dimColor>Don't need to change</Text>
        </Box>
      )
    }
    const lead = 'Suggested: '
    return (
      <Box>
        <Text dimColor={thinking}>
          {lead}
          <Text bold>
            {chosen.label} · {chosen.effort}
          </Text>
          {advice.kind === 'effort' ? ' (effort only)' : ''}          {note ? <Text dimColor> {note}</Text> : null}
        </Text>
      </Box>
    )
  })
}
