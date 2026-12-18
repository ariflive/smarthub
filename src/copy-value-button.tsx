import { useEffect, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'

export function CopyValueButton({ value, label }: { value: string; label: string }) {
  const [feedback, setFeedback] = useState<'copied' | 'failed' | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])

  async function copyValue() {
    let result: 'copied' | 'failed' = 'copied'
    try {
      await navigator.clipboard.writeText(value)
    } catch {
      result = 'failed'
    }
    clearTimeout(timer.current)
    setFeedback(result)
    timer.current = setTimeout(() => setFeedback(null), 1600)
  }

  const hint = `Copy ${label}`
  const message = feedback === 'copied' ? 'Copied' : feedback === 'failed' ? 'Copy failed' : ''
  return (
    <span className="copy-value" data-feedback={feedback ?? undefined}>
      <button type="button" className="copy-value-button" aria-label={hint} onClick={() => void copyValue()}>
        {feedback === 'copied' ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
      </button>
      <span className="copy-value-tooltip" aria-hidden="true">{message || hint}</span>
      <span className="sr-only" role="status">{message}</span>
    </span>
  )
}
