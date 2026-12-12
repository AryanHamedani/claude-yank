import type { SessionMessage } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { fences, preview, split } from './blocks'
import { createClipboard } from './clipboard'
import { numbers, range, select } from './spec'
import { keys, settings } from './settings'
import { indexOf, turnsOf } from './transcript'

const say = (role: SessionMessage['role'], text: string, extra: Partial<SessionMessage> = {}): SessionMessage => ({
  role,
  text,
  toolUses: [],
  ...extra,
})

const REPLY = [
  'Run this:',
  '```bash Rebase onto main',
  'git fetch origin',
  'git rebase origin/main',
  '```',
  '1. Then tell the team:',
  '   ```text',
  '   Hi team, the rebase is done.',
  '   ```',
  'Inline `code` is no block, nor is ```this```.',
  '````md',
  '```js',
  'nested()',
  '```',
  '````',
].join('\n')

const TALK: SessionMessage[] = [
  say('user', 'how do I rebase?'),
  say('assistant', REPLY, {
    toolUses: [{ tool_use_id: 'a', tool: 'Bash', input: { command: 'git status' } }],
  }),
  say('user', '', { toolResults: [{ tool_use_id: 'a', text: 'clean', isError: undefined, result: {} }] as never }),
  say('assistant', 'Done.'),
  say('user', '<command-name>/model</command-name>'),
  say('user', 'and the SQL?'),
  say('assistant', '```sql Count users\nSELECT count(*) FROM users;\n```'),
  say('user', 'thanks'),
  say('assistant', 'Any time.'),
]

const turns = turnsOf(TALK)

test('fences: titled, dedented, nested; inline code is prose', () => {
  expect(fences(REPLY)).toEqual([
    { lang: 'bash', title: 'Rebase onto main', text: 'git fetch origin\ngit rebase origin/main' },
    { lang: 'text', title: '', text: 'Hi team, the rebase is done.' },
    { lang: 'md', title: '', text: '```js\nnested()\n```' },
  ])
  expect(split(REPLY).map(p => p.kind)).toEqual(['prose', 'block', 'prose', 'block', 'prose', 'block'])
  expect(fences('~~~\nunclosed')).toEqual([{ lang: '', title: '', text: 'unclosed' }])
  expect(preview('a'.repeat(40) + '\nmore', 10)).toBe('aaaaaaaaa…')
})

test('turns: prompts, replies across tool calls, commands; engine rows skipped', () => {
  expect(turns.map(t => t.prompt)).toEqual(['how do I rebase?', 'and the SQL?', 'thanks'])
  expect(turns[0]?.reply).toBe(`${REPLY}\n\nDone.`)
  expect(turns[0]?.commands).toEqual(['git status'])
  expect(turns[0]?.blocks.map(b => b.id)).toEqual(['1.1', '1.2', '1.3'])
  expect(turns[1]?.blocks[0]?.title).toBe('Count users')
  expect(indexOf(turns).latest).toEqual([])
})

test('keeps a markup-first prompt, its reply and commands in their own turn', () => {
  const markup = '<details>\nExplain this HTML.\n</details>'
  const exchanges = turnsOf([
    say('user', 'first prompt'),
    say('assistant', 'first reply'),
    say('user', '<command-name>/model</command-name>'),
    say('user', markup),
    say('user', '<ide_opened_file>The user opened example.html</ide_opened_file>'),
    say('assistant', 'HTML reply', {
      toolUses: [{ tool_use_id: 'b', tool: 'Bash', input: { command: 'cat example.html' } }],
    }),
  ])
  expect(select('p2', exchanges)).toEqual({ label: 'prompt #2', items: [markup] })
  expect(exchanges[0]?.reply).toBe('first reply')
  expect(exchanges[1]?.reply).toBe('HTML reply')
  expect(exchanges[1]?.commands).toEqual(['cat example.html'])
})

function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

test('a newer selection waits for the active write and cancels the rest of the old stack', async () => {
  const firstStarted = gate()
  const finishFirst = gate()
  const copied: string[] = []
  const io = {
    write: async ({ text }: { text: string }) => {
      if (text === 'second') {
        firstStarted.release()
        await finishFirst.promise
      }
      copied.push(text)
      return { isCopied: true } as const
    },
    toast: () => {},
    after: (_: number, resume: () => void) => resume(),
  }

  const clipboard = createClipboard()
  const opts = { gapMs: 0, quiet: true }
  const stack = clipboard.copy(io, () => ({ label: 'stack', items: ['first', 'second'] }), opts)
  await firstStarted.promise
  const latest = clipboard.copy(io, () => ({ label: 'latest', items: ['new choice'] }), opts)
  finishFirst.release()
  await Promise.all([stack, latest])
  expect(copied).toEqual(['second', 'new choice'])
})

test('cancelling a copy stops remaining items without erasing the clipboard', async () => {
  const copied: string[] = []
  const clipboard = createClipboard()
  const io = {
    write: async ({ text }: { text: string }) => {
      copied.push(text)
      clipboard.cancel()
      return { isCopied: true } as const
    },
    toast: () => {},
    after: (_: number, resume: () => void) => resume(),
  }

  await clipboard.copy(io, () => ({ label: 'stack', items: ['first', 'second'] }), { gapMs: 0, quiet: true })
  expect(copied).toEqual(['second'])
})

test('a new copy cancels a stack while it waits between writes', async () => {
  const copied: string[] = []
  let resumeStack: () => void = () => { throw Error('no clipboard wait scheduled') }
  const clipboard = createClipboard()
  const io = {
    write: async ({ text }: { text: string }) => { copied.push(text); return { isCopied: true } as const },
    toast: () => {},
    after: (_: number, resume: () => void) => { resumeStack = resume },
  }

  await clipboard.copy(io, () => ({ label: 'stack', items: ['first', 'second'] }), { gapMs: 350, quiet: true })
  expect(copied).toEqual(['second'])
  await clipboard.copy(io, () => ({ label: 'latest', items: ['latest'] }), { gapMs: 350, quiet: true })
  resumeStack()
  await Promise.resolve()
  expect(copied).toEqual(['second', 'latest'])
})

test('an error in a deferred write reports failure without confirming the stack', async () => {
  const copied: string[] = []
  let runNext!: () => void
  let report!: (text: string) => void
  const toast = new Promise<string>(resolve => { report = resolve })
  const clipboard = createClipboard()
  const io = {
    write: async ({ text }: { text: string }) => {
      if (text === 'failure') throw Error('write refused')
      copied.push(text)
      return { isCopied: true } as const
    },
    toast: report,
    after: (_: number, resume: () => void) => { runNext = resume },
  }

  await clipboard.copy(io, () => ({ label: 'stack', items: ['first', 'failure', 'last'] }), { gapMs: 350 })
  runNext()
  expect(await toast).toBe('Could not complete the clipboard stack')
  expect(copied).toEqual(['last'])
})

test('ranges read as written and refuse what is not there', () => {
  expect(range('2-', 4)).toEqual([2, 3, 4])
  expect(range('*', 3)).toEqual([1, 2, 3])
  expect(range('3,1-2,3', 3)).toEqual([3, 1, 2])
  expect(range('5', 3)).toEqual({ error: 'There is no turn 5' })
  expect(range('x', 3)).toEqual({ error: '"x" is not a range: try 3, 2-5, 2- or *' })
  expect(numbers([1, 2, 3, 5, 7, 8])).toBe('1–3, 5, 7–8')
})

test('the grammar picks what it names', () => {
  const items = (spec: string, current?: number) => {
    const got = select(spec, turns, current)
    return 'error' in got ? got.error : got.items
  }
  expect(items('1', 1)).toEqual(['git fetch origin\ngit rebase origin/main'])
  expect(items('1.2')).toEqual(['Hi team, the rebase is done.'])
  expect(items('1.1-2')).toHaveLength(2)
  expect(items('2.1')).toEqual(['SELECT count(*) FROM users;'])
  expect(items('o')).toEqual(['Any time.'])
  expect(items('p2')).toEqual(['and the SQL?'])
  expect(items('o2-3')).toEqual(['## Reply #2\n\n```sql Count users\nSELECT count(*) FROM users;\n```\n\n## Reply #3\n\nAny time.'])
  expect(items('x3')).toEqual(['## #3 · You\n\nthanks\n\n## #3 · Claude\n\nAny time.'])
  expect(items('b*')).toHaveLength(4)
  expect(items('c1')).toEqual(['git status'])
  expect(items('c')).toBe('Claude ran no commands in #3')
  expect(items('2')).toBe('Reply #3 has no blocks')
  expect(items('1.9')).toBe('Reply #1 has no block 9')
  expect(items('q')).toBe('"q" is not a yank word: try 2, o, x1-3, b*')
  expect((select('t', turns) as { items: string[] }).items[0]?.split('\n---\n')).toHaveLength(3)
  expect(select('o', [])).toEqual({ error: 'Nothing to copy yet' })
})

test('settings: a typo falls back, keys remap only when they stay distinct', () => {
  const my = settings({ look: 'fancy', keys: 'prev=k next=j', speakers: 'Me|Bot', stackGapMs: -5 })
  expect(my.look).toBe('card')
  expect([my.keys.prev, my.keys.next, my.keys.reply]).toEqual(['k', 'j', 'o'])
  expect([my.you, my.claude, my.gapMs]).toEqual(['Me', 'Bot', 350])
  expect(keys('reply=p').reply).toBe('o')
  expect(keys('reply=7').reply).toBe('o')
})
