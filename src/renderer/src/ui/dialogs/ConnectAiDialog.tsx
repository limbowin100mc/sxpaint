import { useEffect, useState, type ReactNode } from 'react'
import { Check, Copy } from 'lucide-react'
import type { AppInfo } from '@shared/ipc'
import { Dialog, IconButton } from '../kit'
import { useAiStatus } from '../../engine/ai'
import '../../styles/ai.css'

const EXAMPLES = [
  'Draw a lighthouse on a cliff at sunset',
  'Paint a bowl of lemons in watercolor on its own layer',
  'Add three shiny 3D gems floating over the picture',
  'Look at my drawing and add a matching night sky'
]

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.cssText = 'position:fixed;left:-9999px'
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    ta.remove()
  }
}

function useCopied(): [string | null, (key: string, text: string) => void] {
  const [copied, setCopied] = useState<string | null>(null)
  useEffect(() => {
    if (!copied) return
    const t = setTimeout(() => setCopied(null), 1600)
    return () => clearTimeout(t)
  }, [copied])
  return [copied, (key, text) => void copyText(text).then(() => setCopied(key))]
}

function CodeBlock({ id, code, copied, onCopy }: { id: string; code: string; copied: boolean; onCopy: (id: string, code: string) => void }): ReactNode {
  return (
    <pre className="code-block">
      {code}
      <IconButton label={copied ? 'Copied' : 'Copy'} small onClick={() => onCopy(id, code)}>
        {copied ? <Check size={14} /> : <Copy size={14} />}
      </IconButton>
    </pre>
  )
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

export function ConnectAiDialog({ onClose }: { onClose: () => void }): ReactNode {
  const status = useAiStatus()
  const [info, setInfo] = useState<AppInfo | null>(null)
  const [copied, copy] = useCopied()

  useEffect(() => {
    void window.sxpaint?.getAppInfo().then(setInfo)
  }, [])

  const serverPath = info?.mcpServerPath ?? '<path to sxpaint>/out/mcp/server.js'
  const claudeCode = `claude mcp add sxpaint -- node "${serverPath}"`
  const json = JSON.stringify({ mcpServers: { sxpaint: { command: 'node', args: [serverPath] } } }, null, 2)
  const names = status.clients.filter((n) => n !== 'AI client')
  const connectedText = status.connected
    ? `${joinNames(names.length ? names : ['An AI'])} ${names.length > 1 ? 'are' : 'is'} connected and can draw on this canvas.`
    : 'No AI is connected yet. Add sxpaint to your AI tool below, then ask it to draw.'

  return (
    <Dialog
      title="Connect an AI"
      lede="Claude, or any app that supports MCP, can draw on this canvas while you watch. Everything it does shows up in History and can be undone."
      onClose={onClose}
      wide
      footerNote="If sxpaint is closed, it opens when the AI starts drawing."
      footer={
        <button type="button" className="btn btn--primary" onClick={onClose}>
          Done
        </button>
      }
    >
      <div className="connect-status" data-connected={status.connected} role="status">
        <span className="connect-status__dot" />
        <span>{connectedText}</span>
      </div>

      <section className="connect-section">
        <h3 className="connect-section__title">Claude Code</h3>
        <p className="connect-section__hint">Run this once in a terminal. Then start Claude Code and ask it to draw.</p>
        <CodeBlock id="cc" code={claudeCode} copied={copied === 'cc'} onCopy={copy} />
      </section>

      <section className="connect-section">
        <h3 className="connect-section__title">Claude Desktop, Cursor and other MCP apps</h3>
        <p className="connect-section__hint">
          Add this to the app&apos;s MCP server settings. In Claude Desktop, open Settings, then Developer, then Edit config.
        </p>
        <CodeBlock id="json" code={json} copied={copied === 'json'} onCopy={copy} />
      </section>

      <section className="connect-section">
        <h3 className="connect-section__title">Things to ask for</h3>
        <div className="prompt-list">
          {EXAMPLES.map((ex) => (
            <button key={ex} type="button" className="prompt-chip" onClick={() => copy(ex, ex)}>
              {copied === ex ? <Check size={13} /> : <Copy size={13} />}
              {copied === ex ? 'Copied' : ex}
            </button>
          ))}
        </div>
      </section>
    </Dialog>
  )
}
