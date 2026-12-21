import type { ButtonHTMLAttributes, ComponentType, ReactElement, RefObject } from 'react'
import { createVoiceDictation, type DictationEditor, type VoiceDictation, type VoiceState } from './dictation.js'
import type { DictationAction } from './refinement.js'
import { createVoiceRuntime, type VoiceRuntime } from './runtime.js'
import { voiceMessages, type VoiceMessages } from './messages.js'

export { voiceMessages, type VoiceMessages }

type Icon = ComponentType<{ size: number }>
// Linked plugins can resolve a separate copy of the React declarations. Limit the
// boundary to the hooks and props used here, avoiding nominal ref cleanup symbols.
type Effect = (setup: () => void | (() => void), deps?: readonly unknown[]) => void
export interface VoiceReact extends Pick<typeof import('react'), 'useCallback' | 'useMemo' | 'useRef' | 'useState' | 'useSyncExternalStore'> {
  createElement(tag: string): ReactElement
  Fragment: unknown
  useEffect: Effect
  useLayoutEffect: Effect
}
export interface VoicePrimitives {
  Button: ComponentType<Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'style'> & {
    size: 'sm'; ref?: RefObject<HTMLButtonElement | null>; style?: typeof compact
  }>
  Tooltip: ComponentType<{
    label: string; children: ReactElement<{}>; side: 'top'; portal: boolean
    align?: 'end'; openOnClick?: boolean; maxWidth?: number
  }>
  StateDot: ComponentType<{ state: 'ongoing'; size?: number }>
  Modal: ComponentType<{ open: boolean; onClose(): void; title: string; closeLabel: string; children: ReactElement }>
  IconCompareSplitOutlineRegular: Icon
  IconCloseOutlineRegular: Icon
  IconMicrophoneOutlineRegular: Icon
  IconStopFillRegular: Icon
  IconRefreshOutlineRegular: Icon
  IconSparkleRegular: Icon
  IconWarningTriangleOutlineRegular: Icon
  isBehindModal?(element: HTMLElement | null): boolean
  observeComposition?(document: Document): { guards(event: KeyboardEvent): boolean; dispose(): void }
}

export interface VoiceOptions extends DictationEditor {
  runtime?: VoiceRuntime
  /** Scope Escape and selection-only updates to this editor and its own controls. */
  editorRef: RefObject<HTMLElement | null>
  /** Change this key whenever the target editor, workspace or session changes. */
  scopeKey: string
  locale: string
  onActiveChange?(expanded: boolean): void
  onCancel?(): void
  copyText?(text: string): void
}

export interface VoiceView extends VoiceDictation {
  state: VoiceState
  editorRef: RefObject<HTMLElement | null>
  expanded: boolean
  busy: boolean
  disabled: boolean
  available: boolean
  messages: Readonly<VoiceMessages>
  openSettings?: () => void
  copyText?: (text: string) => void
  triggerRef: RefObject<HTMLButtonElement | null>
  rowRef: RefObject<HTMLDivElement | null>
}

const unavailable = createVoiceRuntime()
const compact = { flex: 'none' as const, width: 28, padding: 0 }
const round = { ...compact, width: 32, height: 32, borderRadius: '50%', background: 'var(--dsw-specific-selector)' }
const secondary = { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }
const preserveSelection = (event: { preventDefault(): void }) => event.preventDefault()

/** Bind once at module scope. Both React and UI primitives come from the consuming DSH Client. */
export function createVoiceControls(React: VoiceReact, ui: VoicePrimitives) {
  const { Button, Tooltip, StateDot, Modal, IconCompareSplitOutlineRegular: Compare,
    IconCloseOutlineRegular: Close, IconMicrophoneOutlineRegular: Mic,
    IconStopFillRegular: Stop, IconRefreshOutlineRegular: Retry, IconSparkleRegular: Refine,
    IconWarningTriangleOutlineRegular: Warning } = ui

  function useVoiceDictation(options: VoiceOptions): VoiceView {
    const { runtime = unavailable, scopeKey, onActiveChange } = options
    const latest = React.useRef(options)
    const rowRef = React.useRef<HTMLDivElement>(null)
    const triggerRef = React.useRef<HTMLButtonElement>(null)
    const voice = React.useMemo(() => createVoiceDictation(runtime, () => latest.current),
      [runtime, scopeKey, options.sessionId, options.workspaceId])
    const restore = React.useRef<VoiceDictation | null>(null)
    const { available, canOpenSettings } = React.useSyncExternalStore(runtime.subscribe, runtime.getSnapshot, runtime.getSnapshot)
    const state = React.useSyncExternalStore(voice.subscribe, voice.getSnapshot, voice.getSnapshot)
    const expanded = state.phase !== 'idle'
    const busy = state.phase === 'requesting' || state.phase === 'recording' || state.phase === 'transcribing'
    React.useLayoutEffect(() => {
      latest.current = options
      voice.sync()
    })
    React.useLayoutEffect(() => voice.cancel, [voice])
    React.useLayoutEffect(() => {
      if (!available) voice.cancel()
    }, [available, voice])
    React.useLayoutEffect(() => {
      if (!expanded || !onActiveChange) return
      onActiveChange(true)
      return () => onActiveChange(false)
    }, [expanded, onActiveChange])

    React.useLayoutEffect(() => {
      if (expanded || !restore.current) return
      const requested = restore.current
      restore.current = null
      if (requested !== voice || !available || ui.isBehindModal?.(triggerRef.current)) return
      if (latest.current.onCancel) latest.current.onCancel()
      else triggerRef.current?.focus({ preventScroll: true })
    }, [voice, expanded, available])
    const cancel = React.useCallback(() => {
      restore.current = voice
      voice.cancel()
    }, [voice])
    React.useEffect(() => {
      if (state.phase !== 'review') return
      const field = options.editorRef.current
      field?.addEventListener('select', voice.sync)
      return () => field?.removeEventListener('select', voice.sync)
    }, [voice, state.phase, options.editorRef])
    React.useEffect(() => {
      if (!expanded || typeof document === 'undefined') return
      const doc = rowRef.current?.ownerDocument ?? document
      const composition = ui.observeComposition?.(doc)
      function escape(event: KeyboardEvent) {
        if (event.key !== 'Escape' || event.repeat || event.defaultPrevented || ui.isBehindModal?.(rowRef.current)) return
        const field = latest.current.editorRef.current, row = rowRef.current
        const path = event.composedPath()
        if (!(field && path.includes(field)) && !(row && path.includes(row))) return
        if (event.isComposing || event.keyCode === 229 || composition?.guards(event)) return
        event.preventDefault()
        event.stopPropagation()
        cancel()
      }
      function blur() { if (voice.getSnapshot().phase === 'recording') voice.cancel() }
      function visibility() {
        const { phase } = voice.getSnapshot()
        if (doc.hidden && (phase === 'requesting' || phase === 'recording' || phase === 'transcribing')) voice.cancel()
      }
      doc.addEventListener('keydown', escape, true)
      doc.addEventListener('visibilitychange', visibility)
      doc.defaultView?.addEventListener('blur', blur)
      return () => {
        composition?.dispose()
        doc.removeEventListener('keydown', escape, true)
        doc.removeEventListener('visibilitychange', visibility)
        doc.defaultView?.removeEventListener('blur', blur)
      }
    }, [voice, expanded, cancel])
    return {
      ...voice, cancel, state, expanded, busy, available, triggerRef, rowRef, editorRef: options.editorRef,
      disabled: !!options.disabled, messages: voiceMessages(options.locale), copyText: options.copyText,
      openSettings: canOpenSettings ? () => { voice.cancel(); runtime.openSettings() } : undefined,
    }
  }

  function RecordingMeter({ state, label }: { state: Extract<VoiceState, { phase: 'recording' }>; label: string }) {
    const svg = React.useRef<SVGSVGElement>(null)
    const [elapsed, setElapsed] = React.useState(0)
    React.useEffect(() => {
      const clock = setInterval(() => setElapsed(Math.max(0, Math.floor((Date.now() - state.startedAt) / 1000))), 250)
      return () => clearInterval(clock)
    }, [state.startedAt])
    React.useEffect(() => {
      if (!svg.current || typeof requestAnimationFrame !== 'function') return
      const bars = Array.from(svg.current.querySelectorAll('line'))
      const levels = new Float32Array(bars.length)
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')
      let frame: number, last = -Infinity
      function sample(now: number) {
        if (now - last >= (reduced?.matches ? 250 : 50)) {
          last = now
          const level = Math.min(1, state.recording.amplitude() * 5)
          if (reduced?.matches) levels.fill(level)
          else {
            levels.copyWithin(0, 1)
            levels[levels.length - 1] = level
          }
          bars.forEach((line, index) => {
            const height = 1 + 17 * levels[index]
            line.setAttribute('y1', String(20 - height))
            line.setAttribute('y2', String(20 + height))
          })
        }
        frame = requestAnimationFrame(sample)
      }
      frame = requestAnimationFrame(sample)
      return () => cancelAnimationFrame(frame)
    }, [state.recording])
    return <>
      <span aria-hidden="true" style={{ ...secondary, fontVariantNumeric: 'tabular-nums' }}>
        {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}
      </span>
      <svg ref={svg} role="img" aria-label={label} viewBox="0 0 512 40" preserveAspectRatio="none"
        style={{ ...secondary, display: 'block', flex: 1, minWidth: 24, width: 0, height: 24 }}>
        {Array.from({ length: 64 }, (_, i) => <line key={i} x1={4 + 8 * i} x2={4 + 8 * i} y1={19} y2={21}
          stroke="currentColor" strokeWidth={3} strokeLinecap="round" opacity={0.25 + i / 96} />)}
      </svg>
    </>
  }

  function RefinementButton({ action, apply, messages: m, disabled }: {
    action: DictationAction; apply: () => void; messages: Readonly<VoiceMessages>; disabled?: boolean
  }) {
    const { kind, model } = action
    const items = kind === 'redo' ? [] : action.items ?? []
    const passive = kind === 'warning' || kind === 'stale' || kind === 'unchanged', busy = kind === 'busy'
    const title = [m[kind === 'failed' ? 'refineFailed' : kind], model, busy ? m.cancel : '', items.length && !passive ? m.warning : '']
      .filter(Boolean).join(' · ')
    const label = [title, ...items.map(({ before, after }) => `${m.before} ${before || '∅'} · ${m.after} ${after || '∅'}`)].join(' · ')
    const hint = [title, ...items.map(({ before, after }) => `${before || '∅'} → ${after || '∅'}`)].join('\n')
    return <Tooltip label={hint} portal side="top" align="end" openOnClick={passive} maxWidth={360}>
      <Button type="button" size="sm" style={compact} data-voice-action={kind} aria-label={label}
        disabled={!passive && disabled} aria-busy={busy} aria-disabled={passive || disabled}
        onMouseDown={preserveSelection} onClick={passive || disabled ? undefined : apply}>
        {busy ? <StateDot state="ongoing" /> : kind === 'unchanged' ? <span aria-hidden="true">=</span>
          : passive ? <Warning size={18} /> : kind === 'refine' ? <Refine size={18} />
          : kind === 'failed' ? <Retry size={18} /> : <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none">
            <path d="M7.5 3 3 7.5 7.5 12 M3 7.5h9a5 5 0 0 1 0 10H8" stroke="currentColor" strokeWidth="1.45"
              strokeLinecap="round" strokeLinejoin="round" transform={kind === 'redo' ? 'translate(20 0) scale(-1 1)' : undefined} />
            {items.length > 0 && <circle cx="16" cy="3" r="3" fill="var(--dsw-alias-state-warn-primary)" />}
          </svg>}
      </Button>
    </Tooltip>
  }

  function CompareVersions({ action, messages: m }: { action: DictationAction; messages: Readonly<VoiceMessages> }) {
    const [open, show] = React.useState(false)
    const { versions, model, items = [] } = action
    if (!versions) return null
    const title = [m.compare, model, items.length && action.kind === 'undo' ? m.warning : ''].filter(Boolean).join(' · ')
    return <>
      <Tooltip label={title} portal side="top" align="end">
        <Button type="button" size="sm" style={compact} data-voice-action="compare" aria-label={title}
          aria-haspopup="dialog" onClick={() => show(true)}><Compare size={18} /></Button>
      </Tooltip>
      {open && <Modal open onClose={() => show(false)} title={m.compare} closeLabel={m.close}>
        <div style={{ maxHeight: '58dvh', overflowY: 'auto', overflowWrap: 'anywhere', fontSize: 13, lineHeight: 1.6,
          whiteSpace: 'pre-wrap', userSelect: 'text' }}>
          <div style={secondary}>{model}</div>
          {items.length > 0 && <section style={{ marginBlock: 12 }}>
            <strong style={{ color: 'var(--dsw-alias-state-warn-primary)' }}>{m.warning}</strong>
            {items.map(({ before, after }, i) => <div key={i}>{before || '∅'} → {after || '∅'}</div>)}
          </section>}
          <h4>{m.before}</h4><p>{versions.original}</p>
          <h4>{m.after}</h4><p>{versions.refined}</p>
        </div>
      </Modal>}
    </>
  }

  function VoiceTrigger({ voice }: { voice: VoiceView }) {
    const { state, messages: m, disabled } = voice
    if (!voice.available || state.phase !== 'idle') return null
    return <>
      <Tooltip label={m.start} side="top" portal>
        <Button ref={voice.triggerRef} type="button" size="sm" style={compact} data-voice-action="start" aria-label={m.start}
          disabled={disabled} onMouseDown={preserveSelection} onClick={voice.start}><Mic size={18} /></Button>
      </Tooltip>
      {state.action && <RefinementButton action={state.action} apply={voice.apply} disabled={disabled} messages={m} />}
      {state.action?.versions && <CompareVersions action={state.action} messages={m} />}
      <span role="status" style={{ ...secondary, minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis',
        ...(!state.action || state.action.kind !== 'failed' ? { position: 'absolute', width: 1, height: 1, clipPath: 'inset(50%)' } : {}) }}>
        {state.action?.kind === 'failed' ? m.refineFailed : state.action?.kind === 'stale' ? m.stale
          : state.action?.kind === 'unchanged' ? m.unchanged : state.action?.kind === 'undo' && state.action.items?.length ? m.warning : ''}
      </span>
    </>
  }

  function VoiceActivity({ voice }: { voice: VoiceView }) {
    const { state, messages: m, disabled, rowRef } = voice
    React.useLayoutEffect(() => {
      const row = rowRef.current
      if (!row || ui.isBehindModal?.(row)) return
      const doc = row.ownerDocument
      // The first render follows selection capture. Allow Enter to reach Stop, then
      // respect any deliberate move back to the editor during recording or review.
      const fromEditor = state.phase === 'requesting' && doc.activeElement === voice.editorRef.current
      if (!fromEditor && doc.activeElement !== doc.body && !row.contains(doc.activeElement)) return
      const target = row.querySelector<HTMLButtonElement>('button:not(:disabled):not([data-voice-action="cancel"])')
        ?? row.querySelector('button')
      target?.focus({ preventScroll: true })
    }, [state.phase, rowRef, voice.editorRef])
    if (state.phase === 'idle' || !voice.available) return null
    const cancelLabel = state.phase === 'review' ? m.discard : state.phase !== 'notice' ? m.cancel
      : state.reason === 'failed' ? m.discardAudio : m.close
    const message = state.phase === 'notice' ? m[state.reason]
      : state.phase === 'review' ? state.overflow ? m.overflow.replace('{count}', String(state.overflow.over)) : m.review
      : state.phase === 'transcribing' && state.waking ? m.waking : m[state.phase]
    const retryLabel = state.phase === 'notice' && state.reason === 'failed' ? m.retry : m.restart
    const settings = state.phase === 'notice' && state.reason === 'notReady' && voice.openSettings
    return <div ref={rowRef} data-voice-activity={state.phase} style={{ display: 'flex', alignItems: 'center',
      width: '100%', minWidth: 0, minHeight: 34, gap: 8, flexWrap: voice.busy ? 'nowrap' : 'wrap' }}>
      <Tooltip label={cancelLabel} side="top" portal>
        <Button type="button" size="sm" style={round} data-voice-action="cancel" aria-label={cancelLabel}
          onMouseDown={preserveSelection} onClick={voice.cancel}><Close size={14} /></Button>
      </Tooltip>
      {'cloud' in state && state.cloud && <span style={secondary}>{m.cloud}</span>}
      {state.phase === 'recording' ? <>
        <RecordingMeter state={state} label={m.recording} />
        <Tooltip label={m.stop} side="top" portal>
          <Button type="button" size="sm" style={round} data-voice-action="stop" aria-label={m.stop}
            onMouseDown={preserveSelection} onClick={voice.stop}><Stop size={14} /></Button>
        </Tooltip>
      </> : <>
        {state.phase !== 'review' && <span role="status" title={message}
          style={{ ...secondary, flex: '1 1 6em', display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          {voice.busy && <StateDot state="ongoing" />}
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: voice.busy ? 'nowrap' : 'normal' }}>{message}</span>
        </span>}
        {state.phase === 'review' && <>
          <details style={{ ...secondary, flex: '1 1 8em', minWidth: 0, whiteSpace: 'normal' }}>
            <summary style={{ cursor: 'pointer' }}><span role="status">{message}</span></summary>
            <div tabIndex={0} style={{ maxHeight: '7em', overflow: 'auto', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
              userSelect: 'text', color: 'var(--dsw-alias-label-primary)' }}>{state.text}</div>
          </details>
          <Button type="button" size="sm" data-voice-action="insert" disabled={disabled || !state.canInsert}
            onMouseDown={preserveSelection} onClick={() => voice.insertPending(!!state.overflow)}>
            {state.overflow ? m.truncate : m.insert}
          </Button>
          {voice.copyText && <Button type="button" size="sm" data-voice-action="copy" onMouseDown={preserveSelection}
            onClick={() => voice.copyText?.(state.text)}>{m.copy}</Button>}
        </>}
        {state.phase === 'notice' && (settings ? <Button type="button" size="sm" data-voice-action="settings"
          onClick={settings}>{m.settings}</Button> : <Tooltip label={retryLabel} side="top" portal>
          <Button type="button" size="sm" style={round} data-voice-action="retry" aria-label={retryLabel}
            onMouseDown={preserveSelection} onClick={voice.retry} disabled={disabled}>
            {state.reason === 'failed' ? <Retry size={18} /> : <Mic size={18} />}
          </Button>
        </Tooltip>)}
      </>}
    </div>
  }

  function VoiceControls({ voice }: { voice: VoiceView }) {
    return voice.expanded ? <VoiceActivity voice={voice} /> : <VoiceTrigger voice={voice} />
  }
  return { useVoiceDictation, VoiceControls, VoiceTrigger, VoiceActivity, RecordingMeter, RefinementButton }
}
