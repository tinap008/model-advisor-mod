import { expect, mock, test } from 'claude-code/testing'
import { decide, firstSendNote, ruleSuggest } from '../hooks/register'

const BAND = {
  plugin: 'model-advisor',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

// Reads a model step's stream to its end, as the engine does.
async function drain(stream: AsyncIterable<unknown>) {
  for await (const _ of stream) void _
}

const DRAFT = 'Write a short email to a customer about their delivery date'
const REC = {
  model: 'claude-sonnet-5-6',
  label: 'Sonnet 5.6',
  effort: 'medium' as const,
  reason: 'short customer email',
  forText: DRAFT,
}

test('shows the suggestion as text only, and never changes the model you picked', async ($, on) => {
  // The session's state in memory, holding a suggestion as if Haiku had just answered.
  const store: Record<string, unknown> = { rec: REC }
  let version = 1
  on('state.get', (_, e) => ({ value: { value: store[e.key] ?? null, version } }))
  on('state.set', (_, e) => {
    store[e.key] = e.value
    version += 1
    return { value: { isSet: true as const, version } }
  })
  on('session.model', () => ({ value: 'claude-opus-5-6' }))
  // A chat already under way, so the first-send check stays out of it.
  on('session.messages', () => ({ value: [{ role: 'user' as const, text: 'earlier', toolUses: [] }] }))
  on('prompt.submit', (_, e) => ({ text: e.text }))

  const sent: Array<{ model: string; effort: unknown }> = []
  on('turn.step', async function* (_, e) {
    sent.push({ model: e.model, effort: e.effort })
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: null }
  })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    const row = await ui.find({ type: 'Text', text: /Suggested/ })
    expect(row?.text).toContain('Sonnet 5.6 · medium')
    expect(await ui.find({ type: 'Button' })).toBeUndefined()
    await ui.unmount()
  }

  await $.prompt.submit({ text: DRAFT, wait: false, origin: { kind: 'composer' } })
  expect(store.rec).toBeNull()
  const step = { turnId: 't1', index: 0, model: 'claude-opus-5-6', effort: 'high', messageCount: 1 } as const
  await drain($.turn.step(step))
  expect(sent[0]).toEqual({ model: 'claude-opus-5-6', effort: 'high' })
})

const OPUS = 'claude-opus-5-6'
const SONNET_REC = { ...REC }
const FABLE_REC = { ...REC, model: 'claude-fable-5-2', label: 'Fable 5.2', effort: 'high' as const }

test('a new chat switches to the cheaper model', () => {
  expect(decide(SONNET_REC, OPUS, null).kind).toBe('switch')
})

test('a short chat under way never switches down', () => {
  const a = decide(SONNET_REC, OPUS, { model: OPUS, effort: 'high', tokens: 8000 })
  expect(a.kind).toBe('effort')
  expect(a.pick).toEqual({ model: OPUS, label: 'Opus 5.6', effort: 'medium' })
})

test('a chat under way never suggests a cheaper model, however long', () => {
  const a = decide(SONNET_REC, OPUS, { model: OPUS, effort: 'high', tokens: 60000 })
  expect(a.kind).toBe('effort')
  expect(a.pick).toEqual({ model: OPUS, label: 'Opus 5.6', effort: 'medium' })
})

test('a chat under way still suggests an effort change on the same model', () => {
  const opusRec = { ...REC, model: OPUS, label: 'Opus 5.6', effort: 'low' as const }
  const a = decide(opusRec, OPUS, { model: OPUS, effort: 'high', tokens: 60000 })
  expect(a.kind).toBe('effort')
  expect(a.pick).toEqual({ model: OPUS, label: 'Opus 5.6', effort: 'low' })
})

test('a long chat still switches up when the task needs a stronger model', () => {
  expect(decide(FABLE_REC, OPUS, { model: OPUS, effort: 'medium', tokens: 60000 }).kind).toBe('switch')
})

const OLD_OPUS = 'claude-opus-5-5'

test('a new chat on an older version is offered the newer one', () => {
  const opusRec = { ...REC, model: OPUS, label: 'Opus 5.6' }
  const a = decide(opusRec, OLD_OPUS, null)
  expect(a.kind).toBe('switch')
  expect(a.pick.model).toBe(OPUS)
  expect(firstSendNote(opusRec, OLD_OPUS, 'medium')).toContain('keep Opus 5.5 · medium')
  // A bare name or a long-context id is the current version, so nothing to offer.
  expect(firstSendNote(opusRec, 'opus', 'medium')).toBeNull()
  expect(firstSendNote(opusRec, 'claude-opus-5-6[1m]', 'medium')).toBeNull()
  expect(firstSendNote({ ...opusRec, model: 'claude-haiku-5-5' }, 'claude-haiku-4-5-20251001', 'medium')).toContain('keep Haiku 4.5')
  expect(firstSendNote(opusRec, 'claude-opus-4-20250514', 'medium')).toContain('keep Opus 4 ')
})

test('a chat under way on an older version keeps it, under its real name', () => {
  const opusRec = { ...REC, model: OPUS, label: 'Opus 5.6', effort: 'low' as const }
  const a = decide(opusRec, OLD_OPUS, { model: OLD_OPUS, effort: 'high', tokens: 60000 })
  expect(a.kind).toBe('effort')
  expect(a.pick).toEqual({ model: OLD_OPUS, label: 'Opus 5.5', effort: 'low' })
})

test('no button when the current setting already fits', () => {
  const opusRec = { ...REC, model: OPUS, label: 'Opus 5.6' }
  expect(decide(opusRec, OPUS, { model: OPUS, effort: 'medium', tokens: 60000 }).kind).toBe('fits')
  expect(decide(SONNET_REC, OPUS, { model: OPUS, effort: 'medium', tokens: 8000 }).kind).toBe('fits')
})

test('first message: holds it once when another model suits it, then lets it through', async ($, on) => {
  const clock = mock.clock(on)
  mock.env(on, { CLAUDE_EFFORT: 'high', CLAUDE_CODE_SESSION_ATTENDED: '1' })
  const store: Record<string, unknown> = {}
  on('state.get', (_, e) => ({ value: { value: store[e.key] ?? null, version: 1 } }))
  on('state.set', (_, e) => {
    store[e.key] = e.value
    return { value: { isSet: true as const, version: 2 } }
  })
  on('session.model', () => ({ value: 'claude-opus-5-6' }))
  on('session.messages', () => ({ value: [] }))
  on('model.complete', () => ({
    value: {
      isAnswered: true,
      text: '{"model":"sonnet","effort":"medium","reason":"short customer email"}',
      usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  }))
  const filled: string[] = []
  on('prompt.fill', (_, e) => {
    filled.push(e.text)
    return { isFilled: true as const, text: e.text, cursor: e.text.length }
  })
  let sent = 0
  on('prompt.submit', (_, e) => {
    sent += 1
    return { text: e.text }
  })

  const first = await $.prompt.submit({ text: DRAFT, wait: false, origin: { kind: 'composer' } })
  expect(sent).toBe(0)
  expect('drop' in first && first.drop).toContain('Suggested: Sonnet 5.6 · medium')
  expect('drop' in first && first.drop).toContain('keep Opus 5.6 · high')
  await clock.advance(200)
  expect(filled).toEqual([DRAFT])

  // Sending again goes through, whatever the picker says now.
  await $.prompt.submit({ text: DRAFT, wait: false, origin: { kind: 'composer' } })
  expect(sent).toBe(1)
})

test('first message: no hold when the picker already matches', () => {
  expect(firstSendNote(SONNET_REC, 'claude-sonnet-5-6', 'medium')).toBeNull()
  expect(firstSendNote(SONNET_REC, 'claude-sonnet-5-6', undefined)).toBeNull()
  expect(firstSendNote(SONNET_REC, 'claude-sonnet-5-6', 'high')).toContain('keep Sonnet 5.6 · high')
})

test('first message: a scheduled task is never held', async ($, on) => {
  mock.env(on, { CLAUDE_EFFORT: 'high', CLAUDE_CODE_SESSION_ATTENDED: '1' })
  on('state.get', () => ({ value: { value: null, version: 1 } }))
  on('state.set', () => ({ value: { isSet: true as const, version: 2 } }))
  on('session.messages', () => ({ value: [] }))
  let sent = 0
  on('prompt.submit', (_, e) => {
    sent += 1
    return { text: e.text }
  })
  await $.prompt.submit({ text: DRAFT, wait: false, origin: { kind: 'task-notification' } as never })
  expect(sent).toBe(1)
})

test('free rules pick a model and effort from the words, with no model call', () => {
  const pick = (t: string) => { const r = ruleSuggest(t); return `${r.label} ${r.effort}` }
  expect(pick('reword this so it sounds friendlier')).toBe('Haiku 5.5 low')
  expect(pick('write a newsletter about our Black Friday reformer sale for next week')).toBe('Sonnet 5.6 low')
  expect(pick('review the Google Ads campaigns and tell me which bids to change')).toBe('Opus 5.6 medium')
  expect(pick('carefully review last month\'s profit by product')).toBe('Opus 5.6 high')
  expect(pick('rebuild the whole Meta account structure for 2027')).toBe('Fable 5.2 high')
  expect(pick('ok thanks, that looks right to me')).toBe('Haiku 5.5 low')
})

test('logs the tokens each Haiku check uses, for the Monday note', async ($, on) => {
  mock.clock(on, { now: Date.UTC(2026, 10, 19, 1) })
  mock.env(on, { HOME: '/Users/test', CLAUDE_CODE_SESSION_ATTENDED: '1', CLAUDE_EFFORT: 'high' })
  on('state.get', () => ({ value: { value: null, version: 1 } }))
  on('state.set', () => ({ value: { isSet: true as const, version: 2 } }))
  on('session.model', () => ({ value: 'claude-opus-5-6' }))
  on('session.messages', () => ({ value: [] }))
  on('session.id', () => ({ value: 's1' }))
  on('model.complete', () => ({
    value: {
      isAnswered: true,
      text: '{"model":"opus","effort":"high","reason":"fits"}',
      usage: { input_tokens: 420, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  }))
  const files: Record<string, string> = {}
  on('fs.write', (_, e) => {
    files[e.path] = e.text
    return { value: undefined }
  })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.prompt.submit({ text: DRAFT, wait: false, origin: { kind: 'composer' } })
  const log = files['/Users/test/.claude/mods/model-advisor-usage/2026-11-19_s1.json']
  expect(JSON.parse(log ?? '{}')).toEqual({ date: '2026-11-19', calls: 1, input: 420, output: 30, cacheRead: 0, cacheWrite: 0 })
})
