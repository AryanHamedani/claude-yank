import type { EngineInterface } from 'claude-code'

const CHORD = 'ctrl+x y'
const ACTION = 'command:yank'

type Block = { context: string; bindings: Record<string, string | null> }
type Bindings = { bindings?: Block[] }

// Claude Code's config folder: CLAUDE_CONFIG_DIR, else ~/.claude (USERPROFILE on Windows).
async function configDir($: EngineInterface): Promise<string | undefined> {
  const custom = await $.env.get('CLAUDE_CONFIG_DIR')
  if (custom) return custom
  const home = (await $.env.get('HOME')) || (await $.env.get('USERPROFILE'))
  return home ? `${home}/.claude` : undefined
}

// Binds ctrl+x y to /yank in the keybindings file, a copy of the file kept
// beside it first. Answers what it did, in one line for a toast.
export async function bind($: EngineInterface): Promise<string> {
  const dir = await configDir($)
  if (dir === undefined) return 'yank: no home folder found, so no keybindings file to write'
  const path = `${dir}/keybindings.json`

  const before = (await $.fs.exists(path)) ? await $.fs.read(path) : '{ "bindings": [] }'
  let file: Bindings
  try {
    file = JSON.parse(before) as Bindings
  } catch {
    return `yank: ${path} is not plain JSON; add "${CHORD}": "${ACTION}" to its Chat bindings by hand`
  }

  if (!file || typeof file !== 'object' || Array.isArray(file) ||
      (file.bindings !== undefined && !Array.isArray(file.bindings))) {
    return `yank: ${path} has an invalid bindings list; no changes made`
  }

  const blocks = (file.bindings ??= [])
  const contexts = { Chat: new Map<string, string | null>(), Global: new Map<string, string | null>() }
  let chat: Block | undefined
  for (const block of blocks) {
    if (block?.context !== 'Chat' && block?.context !== 'Global') continue
    if (!block.bindings || typeof block.bindings !== 'object' || Array.isArray(block.bindings)) {
      return `yank: ${path} has invalid ${block.context} bindings; no changes made`
    }
    if (block.context === 'Chat') chat = block
    for (const [key, action] of Object.entries(block.bindings)) {
      contexts[block.context].set(key.trim().toLowerCase().replace(/\s+/g, ' '), action)
    }
  }
  for (const [key, action] of contexts.Chat) {
    if (action === ACTION) return `yank: already bound in Chat, press ${key}`
  }
  for (const [key, action] of contexts.Global) {
    if (action === ACTION && !contexts.Chat.has(key)) return `yank: already bound globally, press ${key}`
  }
  for (const [context, effective] of Object.entries(contexts)) {
    if (!effective.has(CHORD)) continue
    const taken = effective.get(CHORD)
    return `yank: ${CHORD} is ${taken ?? 'disabled'} in ${context}; bind "${ACTION}" to another key by hand`
  }
  if (chat === undefined) blocks.push((chat = { context: 'Chat', bindings: {} }))
  chat.bindings[CHORD] = ACTION

  await $.fs.write(`${path}.bak-yank`, before)
  await $.fs.write(path, `${JSON.stringify(file, null, 2)}\n`)
  return 'yank: bound ctrl+x y to the palette (your old file is keybindings.json.bak-yank)'
}
