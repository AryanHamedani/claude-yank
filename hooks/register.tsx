import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderSurface } from 'claude-code'

import type { Palette } from '../types'
import { hash, split } from './blocks'
import { createClipboard, type Clipboard, type CopyRequest } from './clipboard'
import { bind } from './keys'
import { settings, type Settings } from './settings'
import { select, type Selection } from './spec'
import { EMPTY, indexOf, isPrompt, turnsOf, type Turn } from './transcript'
import { band, framed, palette, tagged } from './views'

const PANE = 'yank'
const index = atom({ plugin: 'yank', key: 'index' } as const, EMPTY, { shape: 'index-1' })
const view = atom({ plugin: 'yank', key: 'palette' } as const, null, { shape: 'palette-3' })

const GUIDE = `# Copyable blocks
The person copies from your replies by keystroke (the yank mod): each fenced block gets a key. Make what they will paste easy to take.
- Put each thing they would paste in its own fenced block: a command, code, config, a query, a message to send to someone (fence that as \`text\`).
- Name each block on its fence line, after the language, in a few words: \`\`\`bash Rebase onto main
- Write a block exactly as it should be pasted: no \`$ \` prompts, no line numbers, no output mixed into a command.
- Keep prose, tables and explanations out of fences; keep commands that run together in one block.`

const turnsNow = async ($: EngineInterface) => turnsOf(await $.session.messages())

const viewOf = (turns: readonly Turn[], n: number): Palette => ({
  turn: n,
  total: turns.length,
  prompt: turns[n - 1]?.prompt ?? '',
  blocks: turns[n - 1]?.blocks ?? [],
  mode: 'keys',
  draft: '',
  preview: null,
})

async function open($: EngineInterface, my: Settings) {
  const turns = await turnsNow($)
  if (turns.length === 0) return $.ui.toast('Nothing to copy yet: ask Claude something first')
  await update($, view, () => viewOf(turns, turns.length))
  await $.ui.open({ id: PANE, title: 'yank', focus: true, closeOnEscape: true, holdToasts: true, backgroundColor: my.paneBackground })
}

async function rebuild($: EngineInterface) {
  const turns = await turnsNow($)
  // Prompt row ids come from appends alone, so they are kept across rebuilds.
  await update($, index, old =>
    indexOf(turns, Object.fromEntries(Object.entries(old.prompts).filter(([k]) => !k.startsWith('t:')))),
  )
  return turns
}

async function move($: EngineInterface, state: Runtime, n: number) {
  const session = state.session
  const turns = await turnsNow($)
  if (!isCurrent(state, session) || n < 1 || n > turns.length) return
  await update($, view, v => {
    if (v === null || v.turn === n || !isCurrent(state, session)) return v
    resetRange(state)
    return viewOf(turns, n)
  })
}

type Runtime = {
  my: Settings
  clipboard: Clipboard
  session: number
  isActive: boolean
  rangeRevision: number
  rangeSelection: Selection | undefined
}

function isCurrent(state: Runtime, session: number) {
  return state.isActive && session === state.session
}

function resetRange(state: Runtime) {
  state.rangeRevision++
  state.rangeSelection = undefined
}

function put($: EngineInterface, state: Runtime, choose: CopyRequest, surface?: RenderSurface) {
  return state.clipboard.copy({
    write: input => $.ui.copy(input),
    toast: text => { $.ui.toast(text) },
    after: (ms, resume) => { $.clock.after(ms, resume) },
  }, choose, { gapMs: state.my.gapMs, quiet: !state.my.confirm, surface })
}

function copy($: EngineInterface, state: Runtime, spec: string, current?: number, surface?: RenderSurface) {
  return put($, state, async () => {
    if (surface !== undefined) await $.ui.close({ id: PANE })
    const turns = await turnsNow($)
    return select(spec, turns, current ?? turns.length, state.my)
  }, surface)
}

// Keep the exact selection local to the mod; the renderer only needs its preview.
async function draft($: EngineInterface, state: Runtime, text: string, current: number) {
  resetRange(state)
  const revision = state.rangeRevision
  let preview: Palette['preview'] = null
  if (text.trim() !== '') {
    const chosen = select(text, await turnsNow($), current, state.my)
    if (revision !== state.rangeRevision) return
    if ('error' in chosen) {
      preview = { isError: true, label: chosen.error }
    } else {
      state.rangeSelection = chosen
      const all = chosen.items.join('\n\n')
      const lines = all.split('\n')
      preview = { isError: false, revision, label: chosen.label, items: chosen.items.length, lines: lines.length, chars: all.length, sample: lines.slice(0, 6) }
    }
  }
  await update($, view, v =>
    v === null || v.turn !== current || revision !== state.rangeRevision ? v : { ...v, draft: text, preview },
  )
}

function submit($: EngineInterface, state: Runtime, shown: Palette, text: string, surface: RenderSurface) {
  const preview = shown.preview
  if (shown.draft === text && preview?.isError) return
  if (shown.draft !== text || preview?.isError !== false || preview.revision !== state.rangeRevision || state.rangeSelection === undefined) {
    return draft($, state, text, shown.turn)
  }
  const chosen = state.rangeSelection
  resetRange(state)
  return put($, state, async () => {
    await $.ui.close({ id: PANE })
    return chosen
  }, surface)
}

export const register: Register = (on, options) => {
  const my = settings(options)
  const state: Runtime = { my, clipboard: createClipboard(), session: 0, isActive: false, rangeRevision: 0, rangeSelection: undefined }
  const { clipboard } = state

  on('session.start', async ($, e, next) => {
    state.session++
    state.isActive = true
    await $.command.register({
      name: 'yank',
      description: 'Copy from the conversation: /yank opens the palette, /yank o2-5 copies replies 2 to 5',
      argumentHint: '[2 | o | p3 | x1-3 | b* | c | t | keys]',
    })
    const ran = await next(e)
    await rebuild($)
    if ((await $.store.get('welcomed')) !== true) {
      await $.store.set('welcomed', true)
      $.ui.toast('yank is on: /yank opens the palette, /yank keys binds ctrl+x y to it')
    }
    return ran
  })

  on('session.end', async ($, e, next) => {
    const session = ++state.session
    state.isActive = false
    clipboard.cancel()
    resetRange(state)
    if (e.reason !== 'clear') return next(e)
    await update($, index, () => EMPTY)
    await update($, view, () => null)
    const result = await next(e)
    // /clear keeps the host running and does not emit session.start again.
    if (session === state.session) state.isActive = true
    return result
  })

  if (my.guide) {
    on('prompt.compose', async ($, e, next) => {
      const { sections } = await next(e)
      return { sections: [...sections, { id: 'yank:guide', text: GUIDE, scope: 'session' }] }
    })
  }

  // A prompt's row id is known only as it is stored: number it then.
  on('session.append', async ($, e, next) => {
    const stored = await next(e)
    const id = stored.uuid
    if (id !== undefined && e.door === 'prompt' && e.agentId === undefined && !e.message.isMeta) {
      const content = e.message.content
      const text = typeof content === 'string' ? content : content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('\n')
      if (isPrompt(text)) {
        await update($, index, i => ({ ...i, turns: i.turns + 1, prompts: { ...i.prompts, [id]: i.turns + 1 } }))
      }
    }
    return stored
  })

  on('turn.complete', async ($, e, next) => {
    const revision = clipboard.revision
    const ran = await next(e)
    if (e.agentId !== undefined) return ran
    const blocks = (await rebuild($)).at(-1)?.blocks ?? []
    if (revision !== clipboard.revision) return ran
    if (my.autoCopy === 'single' && blocks.length === 1) {
      await put($, state, () => ({ label: 'block 1, ready to paste', items: [blocks[0]!.text] }))
    } else if (my.autoCopy === 'all' && blocks.length > 0) {
      await put($, state, () => ({ label: "the reply's blocks", items: blocks.map(b => b.text) }))
    }
    return ran
  })

  on('command.run', { command: 'yank' }, async ($, e) => {
    const args = e.args.trim()
    if (args === '') {
      resetRange(state)
      await open($, my)
    } else if (args === 'keys') $.ui.toast(await bind($))
    else await copy($, state, args)
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const session = state.session
    const p = await read($, view)
    const { Text } = $.ui.resolve(e)
    if (p === null || !isCurrent(state, session)) return <Text dimColor>Nothing to copy yet.</Text>
    const actions = {
      copy: (spec: string) => { if (isCurrent(state, session)) void copy($, state, spec, p.turn, e.surface) },
      move: (n: number) => { if (isCurrent(state, session)) void move($, state, n) },
      range: () => void update($, view, v => v === null || !isCurrent(state, session) ? v : { ...v, mode: 'range' as const }),
      draft: (text: string) => { if (isCurrent(state, session)) void draft($, state, text, p.turn) },
      submit: (text: string) => { if (isCurrent(state, session)) void submit($, state, p, text, e.surface) },
    }
    return palette($, e, p, actions, my)
  })

  if (my.look !== 'off') {
    on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
      if (e.props.isSummary) return next(e)
      const parts = split(e.props.text)
      if (!parts.some(p => p.kind === 'block')) return next(e)
      const prose = (text: string, isFirstOfReply: boolean) => next({ ...e, props: { ...e.props, text, isFirstOfReply } })
      return framed($, e, parts, await read($, index), my, prose)
    })
  }

  if (my.ids) {
    on('ui.render', { component: 'UserMessage' }, async ($, e, next) => {
      const drawn = await next(e)
      if (e.props.origin.kind !== 'composer' || e.props.isExpanded) return drawn
      const i = await read($, index)
      const turn = i.prompts[e.requestId] || i.prompts[`t:${hash(e.props.text.trim())}`]
      return turn ? tagged($, e, drawn, turn) : drawn
    })
  }

  if (my.band) {
    on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
      const session = state.session
      const { latest } = await read($, index)
      if (e.props.hasSurvey || latest.length === 0 || !isCurrent(state, session)) return next(e)
      return band($, e, latest, b => {
        if (isCurrent(state, session)) void put($, state, () => ({ label: `block ${b.id}`, items: [b.text] }), e.surface)
      }, my)
    })
  }
}
