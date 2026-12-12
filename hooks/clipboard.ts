import type { EngineInterface, RenderSurface } from 'claude-code'

import type { Result } from './spec'

export type CopyRequest = () => Result | Promise<Result>
type CopyOptions = { surface?: RenderSurface; gapMs: number; quiet?: boolean }

type ClipboardIO = {
  write: EngineInterface['ui']['copy']
  toast: (text: string) => void
  sleep: (ms: number) => Promise<void>
}

export type Clipboard = {
  copy: (io: ClipboardIO, choose: CopyRequest, options: CopyOptions) => Promise<void>
  cancel: () => void
  readonly revision: number
}

export function createClipboard(): Clipboard {
  let revision = 0
  let inFlight = Promise.resolve()

  async function copy(
    io: ClipboardIO,
    choose: CopyRequest,
    { surface, gapMs, quiet }: CopyOptions,
  ): Promise<void> {
    const request = ++revision
    const chosen = await choose()
    if (request !== revision) return
    if ('error' in chosen) {
      io.toast(chosen.error)
      return
    }

    // Last-first puts the first item on top of clipboard history. A newer
    // request waits only for the current write, not the old stack's pause.
    const { items, label } = chosen
    for (let i = items.length - 1; i >= 0; i--) {
      await inFlight
      if (request !== revision) return
      const write = io.write({ text: items[i]!, surface })
      inFlight = write.then(() => undefined, () => undefined)
      const done = await write
      if (request !== revision) return
      if (!done.isCopied) {
        io.toast(`Could not copy: ${done.reason}`)
        return
      }
      if (i > 0 && gapMs > 0) await io.sleep(gapMs)
    }

    if (!quiet) {
      io.toast(items.length === 1
        ? `Copied ${label}${size(items)}`
        : `Copied ${label}: ${items.length} items, the first on top`)
    }
  }

  return { copy, cancel: () => { revision++ }, get revision() { return revision } }
}

function size(items: readonly string[]): string {
  const lines = items.join('\n').split('\n').length
  return lines > 1 ? ` (${lines} lines)` : ''
}
