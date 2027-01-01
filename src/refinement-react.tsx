import type { ButtonHTMLAttributes, ComponentType, CSSProperties, KeyboardEvent as KeyEvent, ReactElement, RefObject } from 'react'
import type { DictationAction } from './refinement.js'
import { activeAdvisories, isVisibleEdit, shownText, type PassageDiff } from './passage-diff.js'
import { refinementMessages, type RefinementMessages } from './refinement-messages.js'

export { refinementMessages, type RefinementMessages }

type Icon = ComponentType<{ size: number }>

export interface RefinementButtonStyle {
  readonly flex?: 'none'
  readonly width?: number
  readonly height?: number
  readonly padding?: number
  readonly borderRadius?: string
  readonly cornerShape?: 'round'
  readonly background?: string
  readonly color?: string
}

// Linked plugins can resolve a separate copy of the React declarations. Limit the
// boundary to the hooks and props used here, avoiding nominal ref cleanup symbols.
type Effect = (setup: () => void | (() => void), deps?: readonly unknown[]) => void
export interface RefinementReact extends Pick<typeof import('react'), 'useState' | 'useRef'> {
  useEffect: Effect
  useLayoutEffect: Effect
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
  IconCheckOutlineRegular: Icon
  IconRefreshOutlineRegular: Icon
  IconSparkleRegular: Icon
}

/** `createPortal` of the consumer's `react-dom`. */
export type RefinementPortal = (children: ReactElement<{}>, container: Element) => ReactElement<unknown>

/** Every inline object of the draft, such as a reference chip. */
const ATOM = '\ufffc'
const typography = [
  'fontFamily', 'fontSize', 'fontStyle', 'fontWeight', 'fontVariant', 'fontKerning', 'fontFeatureSettings',
  'lineHeight', 'letterSpacing', 'wordSpacing', 'tabSize', 'textIndent', 'textAlign', 'direction',
  'whiteSpace', 'wordBreak', 'overflowWrap', 'padding', 'borderWidth', 'color', 'minHeight', 'maxHeight',
] as const
const cover: CSSProperties = {
  position: 'absolute', zIndex: 1, boxSizing: 'border-box', border: '0 solid transparent', whiteSpace: 'pre-wrap',
  cursor: 'pointer', userSelect: 'none',
}
const chip: CSSProperties = { borderRadius: 4, padding: '0 4px', background: 'var(--dsw-alias-interactive-bg-hover)' }
const bubble: CSSProperties = {
  position: 'fixed', inset: 'auto', margin: 0, border: 0, borderRadius: 8, padding: '4px 8px', maxWidth: 240,
  fontSize: 13, lineHeight: '20px', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', pointerEvents: 'none',
  background: 'var(--dsw-alias-bg-layer-2)', boxShadow: 'var(--dsw-elevation-prominent)',
}
const dot: CSSProperties = {
  position: 'absolute', top: -2, right: -3, width: 6, height: 6, borderRadius: '50%', cornerShape: 'round',
  background: 'var(--dsw-alias-state-warn-primary)',
}
const compact: RefinementButtonStyle = { flex: 'none', width: 28, padding: 0 }
const flexNone: RefinementButtonStyle = { flex: 'none' }
/** How far a click that would accept the reviewed text has got. */
type Aim = 'over' | 'down'
/** The passage and the check button light up together, so a click on the text reads as pressing that button. */
const aimedText: Record<Aim, CSSProperties> = {
  over: { borderRadius: 3, background: 'var(--dsw-alias-interactive-bg-hover)' },
  down: { borderRadius: 3, background: 'var(--dsw-alias-file-diff-added-bg)' },
}
const aimedButton: Record<Aim, RefinementButtonStyle> = {
  over: { ...compact, color: 'var(--dsw-alias-file-diff-added-marker)', background: 'var(--dsw-alias-file-diff-added-bg)' },
  down: { ...compact, color: 'var(--dsw-alias-file-diff-added-bg)', background: 'var(--dsw-alias-file-diff-added-marker)' },
}
const secondary = { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' }
const srOnly = { position: 'absolute' as const, width: 1, height: 1, overflow: 'hidden' as const, clipPath: 'inset(50%)' }
const mark: CSSProperties = { borderRadius: 3, boxDecorationBreak: 'clone', WebkitBoxDecorationBreak: 'clone' }
const removed: CSSProperties = {
  ...mark, color: 'var(--dsw-alias-file-diff-deleted-marker)', background: 'var(--dsw-alias-file-diff-deleted-bg)',
  textDecoration: 'line-through',
}
const rejected: CSSProperties = { color: 'var(--dsw-alias-label-tertiary)', textDecoration: 'line-through' }
const added: CSSProperties = {
  ...mark, color: 'var(--dsw-alias-file-diff-added-marker)', background: 'var(--dsw-alias-file-diff-added-bg)',
  textDecoration: 'none',
}
const stepped: CSSProperties = {
  ...added, textDecoration: 'underline dotted var(--dsw-alias-file-diff-added-marker)', textUnderlineOffset: 3,
}
const kept: CSSProperties = { textDecoration: 'underline dashed var(--dsw-alias-label-secondary)', textUnderlineOffset: 3 }
const advisoryText: CSSProperties = { marginTop: 4, fontSize: 11, lineHeight: '16px', color: 'var(--dsw-alias-state-warn-primary)' }
const stepRow: CSSProperties = { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' }
const activeStepRow: CSSProperties = { ...stepRow, color: 'var(--dsw-alias-label-primary)', fontWeight: 600 }
function sourceTitles(segment: PassageDiff[number]): string[] {
  if (segment.kind === 'same') return []
  if (!segment.steps) return segment.source ? [segment.source] : []
  return segment.steps.flatMap(step => step.morphismId ? [step.title || step.morphismId] : [])
}

/** An empty positioned summary means the user restored all risky edits. */
function warningSummary({ diff, items }: DictationAction) {
  const edits = diff?.filter(item => item.kind === 'edit') ?? []
  const positioned = edits.some(edit => edit.advisories?.some(item => item.severity === 'warn'))
  const messages = positioned
    ? edits.flatMap(edit => activeAdvisories(edit).filter(item => item.severity === 'warn').map(item => item.message))
    : items.map(({ before, after }) => `${before || '∅'} → ${after || '∅'}`)
  return [...new Set(messages)].slice(0, 3)
}
const displayed = (segment: PassageDiff[number]) => {
  const shown = shownText(segment)
  return isVisibleEdit(segment) && !shown.trim() ? (segment.restored ? segment.after : segment.before) : shown
}
const preserveSelection = (event: { preventDefault(): void }) => event.preventDefault()
/** Give the covered editor the keyboard. A blurred rich editor would otherwise start typing at the top. */
const takeKeys = (editor: HTMLElement) => {
  if (editor.contains(editor.ownerDocument.activeElement)) return
  editor.focus({ preventScroll: true })
  if (!editor.isContentEditable) return
  const selection = editor.ownerDocument.getSelection()
  selection?.selectAllChildren(editor)
  selection?.collapseToEnd()
}
/** The top layer escapes the editor's own scroll box. */
const raise = (node: HTMLElement | null) => { node?.showPopover?.() }

/** Bind once at module scope. Shared across native composer and custom editors. */
export function createRefinementControls(React: RefinementReact, ui: RefinementPrimitives, createPortal: RefinementPortal) {
  const {
    Button, Tooltip, StateDot,
    IconCheckOutlineRegular: Check,
    IconRefreshOutlineRegular: Retry,
    IconSparkleRegular: Refine,
  } = ui

  function History({ redo }: { redo: boolean }) {
    return <svg aria-hidden="true" width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor">
      <path d="M5.75 2.5 2.5 5.75 5.75 9M2.5 5.75h7.25a3.75 3.75 0 0 1 0 7.5H6" transform={redo ? 'translate(16 0) scale(-1 1)' : undefined} />
    </svg>
  }

  /** The usual sign for a set of changes: one added, one removed. */
  function Compare() {
    return <svg aria-hidden="true" width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor">
      <rect x="2" y="2" width="12" height="12" rx="3" />
      <path d="M8 4.5v4M6 6.5h4M6 11h4" />
    </svg>
  }

  function GlossaryIcon() {
    return <svg aria-hidden="true" width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor"
      strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="M2 14 6.5 3 11 14M4 10h5M11 9l2.2 2.2L18 5.5M2 17h9" />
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

  /**
   * Stand in for the editor's text while its edits are reviewed. The editor stays in place underneath and
   * keeps focus, so typing, sending and its own undo still work. A click cannot place the caret through the
   * layer, so the text is one large button instead: an edit switches, anywhere else accepts the review.
   */
  function RefinementReview({ editor, around: { head, tail }, diff, toggle, review, aim, onAim, chips = [], messages: m, disabled }: {
    editor: HTMLElement
    around: NonNullable<DictationAction['review']>
    diff: PassageDiff
    toggle: (index: number) => void
    review: (open: boolean) => void
    aim: Aim | undefined
    onAim: (aim: Aim | undefined) => void
    chips?: readonly string[]
    messages: Readonly<RefinementMessages>
    disabled?: boolean
  }) {
    const layer = React.useRef<HTMLDivElement>(null)
    const [hover, setHover] = React.useState<{ index: number; left: number; bottom: number }>()
    React.useLayoutEffect(() => {
      const node = layer.current
      if (!node) return
      const { opacity, minHeight } = editor.style
      const style = getComputedStyle(editor)
      for (const name of typography) if (style[name]) node.style[name] = style[name]
      const scrolls = style.overflowY === 'auto' || style.overflowY === 'scroll'
      node.style.overflowY = scrolls ? 'auto' : 'visible'
      node.style.overflowX = scrolls ? 'hidden' : 'clip'
      const host = node.offsetParent ?? editor.parentElement
      const fit = () => {
        const box = editor.getBoundingClientRect()
        const parent = host?.getBoundingClientRect()
        if (host && parent && box.width > 0) {
          const fills = host.clientLeft === 0 && Math.abs(box.left - parent.left) < 0.01 && Math.abs(box.right - parent.right) < 0.01
          Object.assign(node.style, fills
            ? { left: '0', right: '0', width: 'auto' }
            : { left: `${box.left - parent.left - host.clientLeft + host.scrollLeft}px`, right: 'auto', width: `${box.width}px` },
          { top: `${box.top - parent.top - host.clientTop + host.scrollTop}px` })
        } else {
          Object.assign(node.style, { left: `${editor.offsetLeft}px`, top: `${editor.offsetTop}px`, right: 'auto', width: `${editor.offsetWidth}px` })
        }
        // Removed words are only visible here, so the review can need another line.
        const height = node.getBoundingClientRect().height
        if (height > 0) editor.style.minHeight = `${height}px`
      }
      fit()
      editor.style.opacity = '0'
      if (scrolls) node.scrollTop = editor.scrollTop
      node.querySelector('[data-voice-edit]')?.scrollIntoView?.({ block: 'nearest' })
      const { activeElement, body } = editor.ownerDocument
      if (!activeElement || activeElement === body) takeKeys(editor)
      const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(fit)
      resize?.observe(editor)
      resize?.observe(node)
      return () => {
        resize?.disconnect()
        editor.style.opacity = opacity
        editor.style.minHeight = minHeight
        if (scrolls) editor.scrollTop = node.scrollTop
      }
    }, [editor])
    React.useEffect(() => {
      const doc = editor.ownerDocument
      const escape = (event: KeyboardEvent) => {
        const path = event.composedPath()
        if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented
          || !path.includes(editor) && !(layer.current && path.includes(layer.current))) return
        event.preventDefault()
        event.stopPropagation()
        review(false)
      }
      doc.addEventListener('keydown', escape, true)
      return () => doc.removeEventListener('keydown', escape, true)
    }, [editor, review])

    // Accepting removes the layer from under the pointer, so no leave event follows.
    React.useEffect(() => () => onAim(undefined), [onAim])
    const accepts = (event: { target: EventTarget }) => !(event.target as Element).closest('[data-voice-edit]')
    const track = (event: { target: EventTarget; buttons: number }) =>
      onAim(!accepts(event) ? undefined : event.buttons & 1 ? 'down' : 'over')

    const label = chips.values()
    const plain = (text: string) => text.split(ATOM).flatMap((part, index) =>
      index ? [<span key={index} style={chip}>{label.next().value ?? '…'}</span>, part] : [part])
    const hovered = hover && diff[hover.index]
    const hoveredEdit = hovered?.kind === 'edit' ? hovered : undefined
    const compound = Boolean(hoveredEdit?.steps && hoveredEdit.steps.length >= 3)
    const other = hoveredEdit && !compound && shownText(hoveredEdit).trim() ? hoveredEdit.restored ? hoveredEdit.after : hoveredEdit.before : ''
    const singleSource = hoveredEdit && !compound ? sourceTitles(hoveredEdit)[0] : undefined
    const advisories = hoveredEdit ? activeAdvisories(hoveredEdit) : []
    const showBubble = Boolean(hoveredEdit && (compound || singleSource || other.trim() || advisories.length))
    const trailingBreak = (tail || diff.map(displayed).join('') || head).endsWith('\n')
    return <div ref={layer} data-voice-review="" role="group" aria-label={m.compare} style={cover}
      onMouseDown={event => { event.preventDefault(); takeKeys(editor) }}
      onPointerOver={track} onPointerDown={track} onPointerUp={track}
      onPointerLeave={() => onAim(undefined)} onPointerCancel={() => onAim(undefined)}
      onClick={event => { if (accepts(event)) review(false) }}>
      {plain(head)}
      <span data-voice-aim={aim} style={aim && aimedText[aim]}>{diff.map((segment, index) => {
        const shown = shownText(segment)
        if (!isVisibleEdit(segment)) return shown
        const { before, after, restored, steps, activeStep } = segment
        // A word that is not in the draft shows struck through, or the edit would have nothing to point at.
        const missing = !shown.trim()
        const intermediate = !restored && Boolean(steps && activeStep !== undefined && activeStep > 0 && activeStep < steps.length - 1)
        const enter = ({ currentTarget }: { currentTarget: HTMLElement }) => {
          const { left, top } = currentTarget.getClientRects()[0] ?? currentTarget.getBoundingClientRect()
          setHover({ index, left: Math.max(8, Math.min(left, innerWidth - 248)), bottom: innerHeight - top + 4 })
        }
        const leave = () => setHover(undefined)
        // An inline element wraps with the text. A button would move as one block.
        return <span key={index} role="button" tabIndex={disabled ? -1 : 0} aria-disabled={disabled} aria-pressed={!restored}
          aria-label={`${m.before} ${before || '∅'} · ${m.after} ${after || '∅'}`} data-voice-edit={index}
          data-voice-step={activeStep}
          style={{ ...missing ? restored ? rejected : removed : restored ? kept : intermediate ? stepped : added, cursor: disabled ? 'default' : 'pointer' }}
          onPointerEnter={enter} onPointerLeave={leave} onFocus={enter} onBlur={leave}
          onClick={() => { if (!disabled) toggle(index) }}
          onKeyDown={(event: KeyEvent<HTMLElement>) => {
            if (disabled || event.repeat || event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            const target = event.currentTarget
            toggle(index)
            // Some editors take focus back after every write.
            requestAnimationFrame(() => target.focus({ preventScroll: true }))
          }}>{displayed(segment)}</span>
      })}</span>
      {plain(tail)}
      {trailingBreak && <br />}
      {hover && showBubble && hoveredEdit && <div ref={raise} popover="manual" role="tooltip"
        style={{ ...bubble, left: hover.left, bottom: hover.bottom }}>
        {compound && hoveredEdit.steps ? <>
          {hoveredEdit.steps.map((step, i) => (
            <div key={i} style={i === (hoveredEdit.activeStep ?? hoveredEdit.steps!.length - 1) ? activeStepRow : stepRow}>
              {i === (hoveredEdit.activeStep ?? hoveredEdit.steps!.length - 1) ? '● ' : '○ '}
              {step.title || step.morphismId || m.before}: {step.text || '∅'}
            </div>
          ))}
          <div style={{ ...secondary, marginTop: 2 }}>{m.stepHint}</div>
        </> : <>
          {other.trim() && <span style={hoveredEdit.restored ? added : removed}>{other}</span>}
          {singleSource && <div style={{ ...secondary, marginTop: 2 }}>{singleSource}</div>}
        </>}
        {advisories.map((adv, i) => (
          <div key={i} style={advisoryText}>{adv.message}</div>
        ))}
      </div>}
    </div>
  }

  function RefinementControls({ action, apply, applyGlossary, toggle, review, editor, chips, messages: m, disabled }: {
    action: DictationAction
    apply: () => void
    applyGlossary?: () => void
    toggle: (index?: number) => void
    review: (open: boolean) => void
    /** The text field the review covers. */
    editor: () => HTMLElement | null | undefined
    /** Labels for the editor's inline objects, in draft order. Each takes one U+FFFC in the draft text. */
    chips?: readonly string[]
    messages: Readonly<RefinementMessages>
    disabled?: boolean
  }) {
    const { kind, model, diff, review: open, termsEnabled, termCount, exampleCount, countsPerSegment, notice, glossary } = action
    const busy = kind === 'busy'
    const settled = kind === 'unchanged' || kind === 'stale'
    const glossaryOnly = kind === 'glossary'
    const glossaryLabel = glossary ? `${glossary.label || m.glossary} · ${glossary.count}` : m.glossary
    const message = kind === 'timeout' ? m.refineTimeout : kind === 'failed' ? m.refineFailed
      : kind === 'stale' ? m.stale : kind === 'unchanged' ? m.unchanged : ''
    const title = diff ? m.compare : busy ? `${m.busy} · ${m.keep}` : settled ? message
      : glossaryOnly ? glossaryLabel : kind === 'selection' ? m.refineSelection : [message, m.refine].filter(Boolean).join(' · ')
    const warnings = kind === 'undo' && !open ? warningSummary(action) : []
    const heading = glossaryOnly ? glossaryLabel : [
      open ? m.done : title, !open && model,
      countsPerSegment && (termCount || exampleCount) && m.maxPerSegment,
      termCount && `${m.termsIncluded} ${termCount}`, exampleCount && `${m.examplesIncluded} ${exampleCount}`,
      !diff && !settled && termsEnabled && m.terms, warnings.length && m.warning,
    ].filter(Boolean).join(' · ')
    const summary = notice ? `${heading}\n${notice}` : heading
    const hint = [summary, ...warnings].join('\n')
    const label = [summary, ...warnings].join(' · ')
    const history = kind === 'redo' ? 'redo' : 'undo'
    const field = open && diff && editor()
    const [aim, setAim] = React.useState<Aim>()
    return <>
      {!glossaryOnly && !open && !busy && glossary && (
        <Tooltip label={glossaryLabel} portal side="top" align="end">
          <Button type="button" size="sm" style={compact} data-voice-action="glossary" aria-label={glossaryLabel}
            disabled={disabled} onMouseDown={preserveSelection} onClick={() => (applyGlossary ?? apply)()}>
            <GlossaryIcon />
          </Button>
        </Tooltip>
      )}
      {open && <Tooltip label={m[history]} portal side="top" align="end">
        <Button type="button" size="sm" style={compact} data-voice-action={history} aria-label={m[history]}
          disabled={disabled} onMouseDown={preserveSelection} onClick={() => toggle()}>
          <History redo={history === 'redo'} />
        </Button>
      </Tooltip>}
      <Tooltip label={hint} portal side="top" align="end" maxWidth={360} openOnClick={settled}>
        <Button type="button" size="sm" style={busy ? flexNone : open && aim ? aimedButton[aim] : compact}
          data-voice-action={open ? 'done' : diff ? 'compare' : kind}
          aria-label={label} aria-busy={busy} disabled={disabled && !busy && !diff && !settled} onMouseDown={preserveSelection}
          onClick={() => { if (diff) review(!open); else if (glossaryOnly) (applyGlossary ?? apply)(); else if (!settled) apply() }}>
          {busy ? <StateDot state="ongoing" /> : <span style={{ position: 'relative', display: 'flex' }}>
            {open || kind === 'unchanged' ? <Check size={18} /> : diff ? <Compare />
              : glossaryOnly ? <GlossaryIcon /> : message && !settled ? <Retry size={18} /> : <Refine size={18} />}
            {(notice || warnings.length > 0 || kind === 'stale') && <span data-voice-warning="" style={dot} />}
          </span>}
          {busy && m.keep}
        </Button>
      </Tooltip>
      <span role="status" style={srOnly}>{summary}</span>
      {open && diff && field && createPortal(<RefinementReview editor={field} around={open} diff={diff} toggle={toggle}
        review={review} aim={aim} onAim={setAim} chips={chips} messages={m} disabled={disabled} />, field.offsetParent ?? field.parentElement ?? field)}
    </>
  }

  return { RefinementActivityRow, RefinementControls }
}
