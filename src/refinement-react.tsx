import type { ButtonHTMLAttributes, ComponentType, CSSProperties, KeyboardEvent, ReactElement, RefObject } from 'react'
import type { DictationAction } from './refinement.js'
import { isVisibleEdit, type PassageDiff } from './passage-diff.js'
import { refinementMessages, type RefinementMessages } from './refinement-messages.js'

export { refinementMessages, type RefinementMessages }

type Icon = ComponentType<{ size: number }>

export interface RefinementButtonStyle {
  readonly flex?: 'none'
  readonly width?: number
  readonly height?: number
  readonly padding?: number
  readonly borderRadius?: string
  readonly background?: string
}

export interface RefinementReact extends Pick<typeof import('react'), 'useState'> {
  createElement(tag: string): ReactElement
  Fragment: unknown
}

export interface RefinementPrimitives {
  Button: ComponentType<Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'style'> & {
    size: 'sm'
    ref?: RefObject<HTMLButtonElement | null>
    style?: RefinementButtonStyle
  }>
  Tooltip: ComponentType<{
    label: string
    children: ReactElement<{}>
    side: 'top'
    portal: boolean
    align?: 'end'
    openOnClick?: boolean
    maxWidth?: number
  }>
  StateDot: ComponentType<{ state: 'ongoing'; size?: number }>
  Modal: ComponentType<{ open: boolean; onClose(): void; title: string; closeLabel: string; children: ReactElement }>
  IconCompareSplitOutlineRegular: Icon
  IconRefreshOutlineRegular: Icon
  IconSparkleRegular: Icon
}

const compact: RefinementButtonStyle = { flex: 'none', width: 28, padding: 0 }
const flexNone: RefinementButtonStyle = { flex: 'none' }
const secondary = { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }
const srOnly = { position: 'absolute' as const, width: 1, height: 1, overflow: 'hidden' as const, clipPath: 'inset(50%)' }
const removed: CSSProperties = { color: 'var(--dsw-alias-state-error-primary)', textDecoration: 'line-through' }
const rejected: CSSProperties = { color: 'var(--dsw-alias-label-tertiary)', textDecoration: 'line-through' }
const added: CSSProperties = {
  textDecoration: 'none', borderRadius: 3,
  background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 18%, transparent)',
}
const kept: CSSProperties = { textDecoration: 'underline dashed var(--dsw-alias-label-tertiary)', textUnderlineOffset: 3 }
const preserveSelection = (event: { preventDefault(): void }) => event.preventDefault()

/** Bind once at module scope. Shared across native composer and custom editors. */
export function createRefinementControls(React: RefinementReact, ui: RefinementPrimitives) {
  const {
    Button, Tooltip, StateDot, Modal,
    IconCompareSplitOutlineRegular: Compare,
    IconRefreshOutlineRegular: Retry,
    IconSparkleRegular: Refine,
  } = ui

  function HistoryIcon({ redo, warn }: { redo: boolean; warn: boolean }) {
    return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none">
      <path d="M7.5 3 3 7.5 7.5 12 M3 7.5h9a5 5 0 0 1 0 10H8" stroke="currentColor" strokeWidth="1.45"
        strokeLinecap="round" strokeLinejoin="round" transform={redo ? 'translate(20 0) scale(-1 1)' : undefined} />
      {warn && <circle cx="16" cy="3.25" r="3" fill="var(--dsw-alias-state-warn-primary)" />}
    </svg>
  }

  function RefinementActivityRow({ model, onKeep, messages: m, rowRef }: {
    model: string
    onKeep: () => void
    messages: Readonly<RefinementMessages>
    rowRef?: RefObject<HTMLDivElement | null>
  }) {
    return <div ref={rowRef} data-voice-activity="refining" style={{
      display: 'flex', alignItems: 'center', gap: 8, width: '100%', minWidth: 0, minHeight: 34,
    }}>
      <StateDot state="ongoing" />
      <span role="status" style={{
        ...secondary, flex: 1, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis',
      }}>
        {m.busy} · {model}
      </span>
      <Button type="button" size="sm" data-voice-action="keep" onMouseDown={preserveSelection} onClick={onKeep}>
        {m.keep}
      </Button>
    </div>
  }

  /** Both wordings of every edit in one paragraph. Struck-through text is the one missing from the draft. */
  function PassageDiffView({ diff, toggle, messages: m, disabled }: {
    diff: PassageDiff
    toggle: (index: number) => void
    messages: Readonly<RefinementMessages>
    disabled?: boolean
  }) {
    return <p data-voice-diff="">
      {diff.map((segment, index) => {
        if (segment.kind === 'same') return <span key={index}>{segment.text}</span>
        const { before, after, restored } = segment
        if (!isVisibleEdit(segment)) return <span key={index}>{restored ? before : after}</span>
        const label = `${m.before} ${before || '∅'} · ${m.after} ${after || '∅'}`
        // An inline element wraps with the paragraph. A button would move as one block.
        return <span key={index} role="button" tabIndex={disabled ? -1 : 0} aria-disabled={disabled} aria-pressed={!restored}
          aria-label={label} title={restored ? m.reapplyEdit : m.restoreEdit} data-voice-edit={index}
          style={{ cursor: disabled ? 'default' : 'pointer' }}
          onClick={() => { if (!disabled) toggle(index) }}
          onKeyDown={(event: KeyboardEvent) => {
            if (disabled || event.repeat || event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            toggle(index)
          }}>
          {before && (restored ? <span style={kept}>{before}</span> : <del style={removed}>{before}</del>)}
          {after && (restored ? <del style={rejected}>{after}</del> : <ins style={added}>{after}</ins>)}
        </span>
      })}
    </p>
  }

  function RefinementModal({ action, toggle, messages: m, disabled, onClose }: {
    action: DictationAction
    toggle: (index: number) => void
    messages: Readonly<RefinementMessages>
    disabled?: boolean
    onClose: () => void
  }) {
    const { kind, model, original, diff, items, termCount } = action
    const message = kind === 'stale' ? m.stale : kind === 'unchanged' ? m.unchanged : ''
    const termsText = termCount === undefined ? '' : termCount > 0 ? `${m.termsIncluded} ${termCount}` : m.termsNone
    const meta = [model, termsText].filter(Boolean).join(' · ')
    return <Modal open onClose={onClose} title={m.compare} closeLabel={m.close}>
      <div style={{
        maxHeight: '58dvh', overflowY: 'auto', overflowWrap: 'anywhere', fontSize: 13, lineHeight: 1.6,
        whiteSpace: 'pre-wrap', userSelect: 'text',
      }}>
        <div style={secondary}>{meta}</div>
        {message && <p>{message}</p>}
        {items.length > 0 && <section style={{ marginBlock: 12 }}>
          <strong style={{ color: 'var(--dsw-alias-state-warn-primary)' }}>{m.warning}</strong>
          {items.map(({ before, after }, i) => <div key={i}>{before || '∅'} → {after || '∅'}</div>)}
        </section>}
        {diff ? <>
          <PassageDiffView diff={diff} toggle={toggle} messages={m} disabled={disabled} />
          <div style={secondary}>{m.switchHint}</div>
        </> : <><h4>{m.before}</h4><p>{original}</p></>}
      </div>
    </Modal>
  }

  function RefinementControls({ action, apply, toggle, messages: m, disabled }: {
    action: DictationAction
    apply: () => void
    toggle: (index: number) => void
    messages: Readonly<RefinementMessages>
    disabled?: boolean
  }) {
    const [open, setOpen] = React.useState(false)
    const { kind, model, diff, items, termsEnabled } = action
    const busy = kind === 'busy'
    const redo = kind === 'redo'
    const warn = kind === 'undo' && items.length > 0
    const details = kind === 'unchanged' || kind === 'stale'
    const message = kind === 'timeout' ? m.refineTimeout : kind === 'failed' ? m.refineFailed
      : kind === 'stale' ? m.stale : kind === 'unchanged' ? m.unchanged : ''
    const title = busy ? `${m.busy} · ${m.keep}` : diff ? m[redo ? 'redo' : 'undo']
      : kind === 'selection' ? m.refineSelection : details ? message : [message, m.refine].filter(Boolean).join(' · ')
    const summary = [title, model, warn ? m.warning : '', details ? m.compare : !diff && termsEnabled ? m.terms : '']
      .filter(Boolean).join(' · ')
    const diffItems = redo ? [] : items
    const hint = [summary, ...diffItems.map(({ before, after }) => `${before || '∅'} → ${after || '∅'}`)].join('\n')
    const ariaLabel = [summary, ...diffItems.map(({ before, after }) => `${m.before} ${before || '∅'} · ${m.after} ${after || '∅'}`)].join(' · ')
    const compareTitle = [m.compare, model, warn ? m.warning : ''].filter(Boolean).join(' · ')
    const icon = busy ? <StateDot state="ongoing" /> : diff ? <HistoryIcon redo={redo} warn={warn} />
      : details ? <Compare size={18} /> : message ? <Retry size={18} /> : <Refine size={18} />
    const canInspect = !!(diff || details)
    if (open && !canInspect) setOpen(false)
    return <>
      <Tooltip label={hint} portal side="top" align="end" maxWidth={360}>
        <Button type="button" size="sm" style={busy ? flexNone : compact} data-voice-action={kind} aria-label={ariaLabel}
          aria-busy={busy} aria-haspopup={details ? 'dialog' : undefined} disabled={disabled && !busy && !details}
          onMouseDown={preserveSelection} onClick={() => details ? setOpen(true) : apply()}>
          {icon}{busy && m.keep}
        </Button>
      </Tooltip>
      {diff && <Tooltip label={compareTitle} portal side="top" align="end">
        <Button type="button" size="sm" style={compact} data-voice-action="compare" aria-label={compareTitle}
          aria-haspopup="dialog" onMouseDown={preserveSelection} onClick={() => setOpen(true)}>
          <Compare size={18} />
        </Button>
      </Tooltip>}
      <span role="status" style={srOnly}>{summary}</span>
      {open && canInspect && <RefinementModal action={action} toggle={toggle} messages={m} disabled={disabled}
        onClose={() => setOpen(false)} />}
    </>
  }

  return { RefinementActivityRow, RefinementControls }
}
