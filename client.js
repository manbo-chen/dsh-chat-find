/**
 * Find in conversation — Client half.
 *
 * A browser-like find bar for the current transcript: Ctrl/Cmd+F opens it,
 * matches are highlighted with the CSS Custom Highlight API (no DOM is
 * wrapped or rewritten), and Enter / Shift+Enter step through them.
 */
window.__ModuleLoader__.load({
  id: 'dsh-chat-find',
  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement
    const {
      useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore,
    } = React

    /** Locale namespace owned by this plugin. */
    const NS = 'chatFind'
    /** Upper bound on matches: a very common word in a long transcript must stay cheap. */
    const MATCH_CAP = 2000
    const HIGHLIGHT_MATCH = 'dsh-chat-find-match'
    const HIGHLIGHT_ACTIVE = 'dsh-chat-find-active'
    /** The rendered transcript column declared by the Chat view. */
    const FLOW_SELECTOR = '[data-chat-flow]'
    /** The host scrollport that carries the sticky composer's height. */
    const HOST_SCROLL_SELECTOR = '[data-conversation-scroll]'
    /** Subtrees that never carry conversation copy. */
    const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'INPUT', 'SELECT', 'OPTION'])
    /** Elements whose text is one searchable run; inline children stay inside their block. */
    const BLOCK_TAGS = new Set([
      'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DETAILS', 'DIV', 'DL', 'DT',
      'FIGCAPTION', 'FIGURE', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER',
      'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'SUMMARY', 'TABLE', 'TBODY',
      'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
    ])
    const IS_MAC = typeof navigator !== 'undefined'
      && /Mac|iPhone|iPad/u.test(navigator.platform || navigator.userAgent)
    /** Shortcut hint shown in tooltips; the Web build binds a different default. */
    let keyHint = IS_MAC ? '⌘F' : 'Ctrl+F'

    const DICTS = {
      en: {
        title: 'Find in conversation',
        placeholder: 'Find in conversation',
        previous: 'Previous match',
        next: 'Next match',
        close: 'Close search',
        noResults: 'No results',
      },
      zh: {
        title: '在对话中查找',
        placeholder: '在对话中查找',
        previous: '上一处',
        next: '下一处',
        close: '关闭查找',
        noResults: '无结果',
      },
    }

    /** The outermost visible transcript column, or null outside a conversation. */
    function transcript() {
      const candidates = document.querySelectorAll(FLOW_SELECTOR)
      let detached = null
      for (const element of candidates) {
        // A group seat repeats the marker inside the column; only the column
        // owns the whole transcript.
        if (element.parentElement !== null && element.parentElement.closest(FLOW_SELECTOR) !== null) continue
        const box = element.getBoundingClientRect()
        if (box.width > 0 && box.height > 0) return element
        if (detached === null) detached = element
      }
      return detached
    }

    /** Nearest ancestor that actually scrolls; null when nothing overflows. */
    function scrollParent(element) {
      for (let parent = element.parentElement; parent !== null; parent = parent.parentElement) {
        const style = getComputedStyle(parent)
        if (/(auto|scroll)/u.test(style.overflowY) && parent.scrollHeight > parent.clientHeight + 2) return parent
      }
      return null
    }

    /** The scrollport the transcript lives in, or null when the page itself scrolls. */
    function transcriptScrollport() {
      const flow = transcript()
      if (flow === null) return null
      return scrollParent(flow) ?? flow.closest(HOST_SCROLL_SELECTOR)
    }

    /**
     * Sticky composer height. The host publishes it inline on the scrollport
     * it covers; the seat is absolutely positioned, so it is not part of
     * `scrollHeight` and must be kept clear explicitly.
     */
    function composerHeight(scroller) {
      const raw = getComputedStyle(scroller).getPropertyValue('--dsh-composer-height')
      const parsed = Number.parseFloat(raw)
      if (Number.isFinite(parsed) && parsed > 0) return Math.min(parsed, 340)
      return scroller.hasAttribute('data-conversation-scroll') ? 152 : 0
    }

    /** Whether a subtree must stay out of the match set. */
    function skipped(element) {
      return SKIP_TAGS.has(element.tagName)
        || element.hasAttribute('hidden')
        || element.getAttribute('aria-hidden') === 'true'
        || element.hasAttribute('data-chat-history')
    }

    /**
     * Collect matches in the flow's rendered text. Text under `hidden`
     * subtrees (folded work steps) is skipped deliberately, and a match may
     * span inline boundaries inside one block — a phrase that crosses
     * `<strong>` or `<code>` still matches, like the browser's own find.
     */
    function collect(flow, query) {
      const matches = []
      const needle = query.toLocaleLowerCase()
      let truncated = false
      let segment = []
      let offset = 0

      const push = (ranges) => {
        matches.push({ ranges })
        if (matches.length >= MATCH_CAP) truncated = true
      }

      /** One range per text node the match covers; a match crossing nodes yields several. */
      const rangesFor = (entries, start, end) => {
        const ranges = []
        let cursor = start
        for (const entry of entries) {
          const entryEnd = entry.start + entry.text.length
          if (entryEnd <= cursor) continue
          if (entry.start >= end) break
          const from = Math.max(0, cursor - entry.start)
          const to = Math.min(entry.text.length, end - entry.start)
          if (to > from) {
            const range = document.createRange()
            range.setStart(entry.node, from)
            range.setEnd(entry.node, to)
            ranges.push(range)
          }
          cursor = entryEnd
        }
        return ranges
      }

      /** Fallback when case folding changes length: match inside single nodes. */
      const flushPerNode = (entries) => {
        for (const entry of entries) {
          const haystack = entry.text.toLocaleLowerCase()
          let from = 0
          for (;;) {
            const at = haystack.indexOf(needle, from)
            if (at === -1) break
            const end = Math.min(entry.text.length, at + query.length)
            if (end <= at) {
              from = at + 1
              continue
            }
            const range = document.createRange()
            range.setStart(entry.node, at)
            range.setEnd(entry.node, end)
            push([range])
            if (truncated) return
            from = at + Math.max(1, needle.length)
          }
        }
      }

      const flush = () => {
        if (segment.length === 0) return
        const entries = segment
        segment = []
        offset = 0
        const joined = entries.map((entry) => entry.text).join('')
        const haystack = joined.toLocaleLowerCase()
        if (haystack.length !== joined.length) {
          flushPerNode(entries)
          return
        }
        let from = 0
        for (;;) {
          const at = haystack.indexOf(needle, from)
          if (at === -1) return
          const ranges = rangesFor(entries, at, at + query.length)
          if (ranges.length > 0) push(ranges)
          if (truncated) return
          from = at + Math.max(1, query.length)
        }
      }

      const walk = (parent) => {
        for (let child = parent.firstChild; child !== null; child = child.nextSibling) {
          if (truncated) return
          if (child.nodeType === Node.TEXT_NODE) {
            const text = child.nodeValue
            if (text === null || text === '') continue
            segment.push({ node: child, text, start: offset })
            offset += text.length
            continue
          }
          if (child.nodeType !== Node.ELEMENT_NODE || skipped(child)) continue
          const block = BLOCK_TAGS.has(child.tagName)
          if (block) flush()
          walk(child)
          if (block) flush()
        }
      }

      walk(flow)
      flush()
      return { matches, truncated }
    }

    /** Whether the browser exposes the Custom Highlight API. */
    function highlightSupport() {
      return typeof CSS !== 'undefined' && CSS.highlights !== undefined && typeof Highlight === 'function'
    }

    /** Text the user already selected in the transcript, used to seed the query. */
    function selectedText() {
      const selection = window.getSelection()
      if (selection === null || selection.isCollapsed) return ''
      const text = selection.toString().replace(/\s+/gu, ' ').trim()
      if (text === '' || text.length > 200) return ''
      const anchor = selection.anchorNode
      const flow = transcript()
      if (anchor === null || flow === null || !flow.contains(anchor)) return ''
      return text
    }

    /** The one find-bar state shared by the overlay, the header trigger, and the shortcut. */
    function createStore() {
      const listeners = new Set()
      let state = {
        open: false,
        query: '',
        total: 0,
        active: 0,
        searched: false,
        truncated: false,
        focusToken: 0,
      }
      /** One entry per match; a match that crosses inline nodes owns several ranges. */
      let matches = []
      let highlights = null
      let observer = null
      let timer = 0
      let lastFlow = null
      let returnFocus = null

      const notify = () => {
        for (const listener of [...listeners]) listener()
      }
      const patch = (next) => {
        state = { ...state, ...next }
        notify()
      }

      const subscribe = (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      }
      const getSnapshot = () => state

      function ensureHighlights() {
        if (highlights !== null) return highlights
        if (!highlightSupport()) return null
        const match = new Highlight()
        const active = new Highlight()
        CSS.highlights.set(HIGHLIGHT_MATCH, match)
        CSS.highlights.set(HIGHLIGHT_ACTIVE, active)
        highlights = { match, active }
        return highlights
      }

      function paint() {
        const layers = ensureHighlights()
        if (layers === null) return
        layers.match.clear()
        layers.active.clear()
        for (const match of matches) for (const range of match.ranges) layers.match.add(range)
        const current = matches[state.active]
        if (current !== undefined) for (const range of current.ranges) layers.active.add(range)
      }

      function unpaint() {
        if (highlights === null) return
        highlights.match.clear()
        highlights.active.clear()
      }

      /** First visible-or-below match, so the search continues from the reader's place. */
      function pickStart() {
        const box = transcriptScrollport()
        if (box === null || matches.length === 0) return 0
        const viewport = box.getBoundingClientRect()
        const edge = viewport.top + 16
        for (let index = 0; index < matches.length; index += 1) {
          const rects = matches[index].ranges[0].getClientRects()
          if (rects.length > 0 && rects[rects.length - 1].bottom > edge) return index
        }
        return 0
      }

      function scrollToActive() {
        const match = matches[state.active]
        if (match === undefined || match.ranges.length === 0) return
        const firstRects = match.ranges[0].getClientRects()
        const lastRects = match.ranges[match.ranges.length - 1].getClientRects()
        if (firstRects.length === 0 || lastRects.length === 0) return
        const first = firstRects[0]
        const last = lastRects[lastRects.length - 1]
        const box = transcriptScrollport()
        if (box === null) {
          const host = match.ranges[0].startContainer.parentElement
          if (host !== null) host.scrollIntoView({ block: 'center', inline: 'nearest' })
          return
        }
        const viewport = box.getBoundingClientRect()
        // The bar floats over the transcript's top edge, so a match scrolled to
        // the very top would sit underneath it.
        const topPad = 56
        const bottomPad = 20 + composerHeight(box)
        if (first.top < viewport.top + topPad) {
          box.scrollTop += first.top - (viewport.top + topPad)
          return
        }
        if (last.bottom > viewport.bottom - bottomPad) {
          box.scrollTop += last.bottom - (viewport.bottom - bottomPad)
        }
      }

      function runSearch(reset) {
        const flow = transcript()
        lastFlow = flow
        const query = state.query
        if (flow === null || query.trim() === '') {
          matches = []
          unpaint()
          patch({ total: 0, active: 0, searched: query.trim() !== '', truncated: false })
          return
        }
        const found = collect(flow, query)
        matches = found.matches
        const total = matches.length
        const active = total === 0 ? 0 : reset ? pickStart() : Math.min(state.active, total - 1)
        state = { ...state, total, active, searched: true, truncated: found.truncated }
        paint()
        notify()
        if (reset && total > 0) scrollToActive()
      }

      function schedule() {
        clearTimeout(timer)
        timer = setTimeout(() => {
          timer = 0
          if (state.open) runSearch(false)
        }, 180)
      }

      function ensureObserver() {
        if (observer !== null) return
        observer = new MutationObserver((records) => {
          if (!state.open || state.query.trim() === '') return
          const flow = transcript()
          if (flow === null) return
          if (flow !== lastFlow || records.some((record) => flow.contains(record.target))) schedule()
        })
        observer.observe(document.body, { childList: true, subtree: true, characterData: true })
      }

      function stopObserver() {
        if (observer === null) return
        observer.disconnect()
        observer = null
      }

      function openBar() {
        if (state.open) {
          patch({ focusToken: state.focusToken + 1 })
          return
        }
        const seed = selectedText()
        returnFocus = document.activeElement
        ensureObserver()
        state = {
          ...state,
          open: true,
          focusToken: state.focusToken + 1,
          ...(seed === '' ? {} : { query: seed }),
        }
        notify()
        runSearch(true)
      }

      function closeBar() {
        if (!state.open) return
        stopObserver()
        clearTimeout(timer)
        timer = 0
        unpaint()
        matches = []
        patch({ open: false, total: 0, active: 0, searched: false, truncated: false })
        const target = returnFocus
        returnFocus = null
        if (target !== null && target.isConnected && typeof target.focus === 'function') {
          target.focus({ preventScroll: true })
        }
      }

      function setQuery(value) {
        // Search in the same commit as the keystroke: the counter always
        // describes the string currently in the field.
        state = { ...state, query: value }
        runSearch(true)
      }

      function step(delta) {
        if (matches.length === 0) return
        const active = (state.active + delta + matches.length) % matches.length
        state = { ...state, active }
        paint()
        notify()
        scrollToActive()
      }

      function dispose() {
        stopObserver()
        clearTimeout(timer)
        timer = 0
        matches = []
        listeners.clear()
        if (highlights !== null) {
          CSS.highlights.delete(HIGHLIGHT_MATCH)
          CSS.highlights.delete(HIGHLIGHT_ACTIVE)
          highlights = null
        }
      }

      return { subscribe, getSnapshot, openBar, closeBar, setQuery, step, dispose }
    }

    const store = createStore()

    // ---------------------------------------------------------------------
    // Icons (own geometry, currentColor, sized for the 14–16px control rows).
    // ---------------------------------------------------------------------

    function IconSearch({ size = 15, className }) {
      return h('svg', {
        className, width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        'aria-hidden': 'true', focusable: 'false',
      },
      h('circle', { cx: 7, cy: 7, r: 4.5, stroke: 'currentColor', strokeWidth: 1.5 }),
      h('path', { d: 'M10.4 10.4 13.7 13.7', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }))
    }

    function IconChevron({ size = 14, up }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        'aria-hidden': 'true', focusable: 'false',
      }, h('path', {
        d: up ? 'M4 10 8 6 12 10' : 'M4 6 8 10 12 6',
        stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round',
      }))
    }

    function IconClose({ size = 14 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16', fill: 'none',
        'aria-hidden': 'true', focusable: 'false',
      },
      h('path', { d: 'M4.5 4.5 11.5 11.5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }),
      h('path', { d: 'M11.5 4.5 4.5 11.5', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' }))
    }

    const BAR_CSS = `
.dsh-chat-find {
  position: absolute;
  z-index: 30;
  display: flex;
  align-items: center;
  gap: 2px;
  box-sizing: border-box;
  height: 38px;
  padding: 0 4px 0 10px;
  border: 0.5px solid var(--dsw-alias-border-l1);
  border-radius: 12px;
  background: var(--dsw-alias-bg-overlay);
  box-shadow: var(--dsw-elevation-panel);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 18px;
  /* The frame-wide layer is click-through; this entry opts back in even when
     the slot renderer wraps it in a non-interactive container. */
  pointer-events: auto;
}
.dsh-chat-find:focus-within {
  box-shadow: var(--dsw-elevation-panel), 0 0 0 1px var(--dsw-alias-brand-primary);
}
.dsh-chat-find__glyph {
  flex: none;
  margin-right: 2px;
  color: var(--dsw-alias-label-secondary);
}
.dsh-chat-find__input {
  flex: 1 1 auto;
  min-width: 0;
  height: 30px;
  padding: 0 4px;
  border: 0;
  outline: none;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 13px;
}
.dsh-chat-find__input::placeholder {
  color: var(--dsw-alias-label-secondary);
}
.dsh-chat-find__count {
  flex: none;
  min-width: 44px;
  padding-right: 2px;
  text-align: right;
  color: var(--dsw-alias-label-secondary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dsh-chat-find__icon {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 26px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.dsh-chat-find__icon:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent));
}
.dsh-chat-find__icon:disabled {
  opacity: 0.35;
  cursor: default;
}
.dsh-chat-find__icon:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
.dsh-chat-find__divider {
  flex: none;
  width: 0.5px;
  height: 18px;
  margin: 0 2px;
  background: var(--dsw-alias-border-l1);
}
::highlight(dsh-chat-find-match) {
  background-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent);
}
::highlight(dsh-chat-find-active) {
  background-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 58%, transparent);
  text-decoration: underline;
}
`

    /**
     * One step control. Mouse-down is swallowed so pressing it never takes
     * focus away from the field: Enter keeps stepping and typing keeps editing.
     */
    function StepButton({ label, keys, disabled, delta }) {
      return h('button', {
        type: 'button',
        className: 'dsh-chat-find__icon',
        'aria-label': label,
        title: `${label} (${keys})`,
        disabled,
        onMouseDown: (event) => { event.preventDefault() },
        onClick: () => { store.step(delta) },
      }, h(IconChevron, { up: delta < 0 }))
    }

    /** Floating find bar; anchored to the transcript area, not to the page. */
    function FindBar({ t }) {
      const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
      const rootRef = useRef(null)
      const inputRef = useRef(null)
      const [box, setBox] = useState(null)

      const place = useCallback(() => {
        const root = rootRef.current
        if (root === null) return
        // The absolutely positioned bar resolves against this containing block.
        const layer = root.offsetParent instanceof Element ? root.offsetParent : root.parentElement
        if (layer === null) return
        const layerBox = layer.getBoundingClientRect()
        const column = transcript()
        const target = column === null ? null : (scrollParent(column) ?? column.closest(HOST_SCROLL_SELECTOR) ?? column)
        const apply = (next) => {
          // Content growth resizes the transcript constantly; only a real
          // geometry change should re-render the bar.
          setBox(current => current !== null && current.top === next.top && current.right === next.right
            && current.width === next.width ? current : next)
        }
        if (target === null) {
          apply({ top: 72, right: 16, width: 320 })
          return
        }
        const targetBox = target.getBoundingClientRect()
        const top = Math.max(layerBox.top + 8, targetBox.top + 10) - layerBox.top
        const right = Math.max(12, layerBox.right - targetBox.right + 14)
        const width = Math.max(220, Math.min(344, targetBox.width - 28))
        apply({ top: Math.round(top), right: Math.round(right), width: Math.round(width) })
      }, [])

      useLayoutEffect(() => {
        if (!state.open) return undefined
        place()
        const onResize = () => { place() }
        window.addEventListener('resize', onResize)
        const layer = rootRef.current === null ? null : rootRef.current.offsetParent
        let observer = null
        if (typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(onResize)
          if (layer instanceof Element) observer.observe(layer)
          // The transcript column narrows when the right sidebar opens, which
          // moves the bar's anchor even though the frame itself did not resize.
          const column = transcript()
          if (column !== null) observer.observe(column)
        }
        return () => {
          window.removeEventListener('resize', onResize)
          if (observer !== null) observer.disconnect()
        }
      }, [state.open, place])

      useEffect(() => {
        if (!state.open) return
        const input = inputRef.current
        if (input === null) return
        input.focus({ preventScroll: true })
        input.select()
      }, [state.open, state.focusToken])

      // Esc closes from anywhere, not only from the field: the bar is not a
      // modal, and clicking a step control must not strand the shortcut.
      useEffect(() => {
        if (!state.open) return undefined
        const onKeyDown = (event) => {
          if (event.key !== 'Escape' || event.defaultPrevented) return
          event.preventDefault()
          event.stopPropagation()
          store.closeBar()
        }
        document.addEventListener('keydown', onKeyDown)
        return () => { document.removeEventListener('keydown', onKeyDown) }
      }, [state.open])

      if (!state.open) return null

      const typed = state.query.trim() !== ''
      const count = !typed || !state.searched
        ? ''
        : state.total === 0
          ? t('noResults')
          : `${Math.min(state.active + 1, state.total)} / ${state.total}${state.truncated ? '+' : ''}`
      const empty = state.total === 0

      return h(React.Fragment, null,
        h('style', { key: 'css' }, BAR_CSS),
        h('div', {
          key: 'bar',
          ref: rootRef,
          className: 'dsh-chat-find',
          role: 'search',
          'aria-label': t('title'),
          style: box === null
            ? { top: 0, right: 0, visibility: 'hidden' }
            : { top: box.top, right: box.right, width: box.width },
        },
        h(IconSearch, { className: 'dsh-chat-find__glyph' }),
        h('input', {
          ref: inputRef,
          className: 'dsh-chat-find__input',
          type: 'text',
          value: state.query,
          placeholder: t('placeholder'),
          'aria-label': t('placeholder'),
          autoComplete: 'off',
          autoCorrect: 'off',
          autoCapitalize: 'off',
          spellCheck: false,
          onChange: (event) => { store.setQuery(event.target.value) },
          onKeyDown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              store.step(event.shiftKey ? -1 : 1)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              store.closeBar()
            }
          },
        }),
        h('span', {
          className: 'dsh-chat-find__count',
          role: 'status',
          'aria-live': 'polite',
          'aria-atomic': 'true',
        }, count),
        h(StepButton, { label: t('previous'), keys: 'Shift+Enter', disabled: empty, delta: -1 }),
        h(StepButton, { label: t('next'), keys: 'Enter', disabled: empty, delta: 1 }),
        h('span', { className: 'dsh-chat-find__divider', 'aria-hidden': 'true' }),
        h('button', {
          type: 'button',
          className: 'dsh-chat-find__icon',
          'aria-label': t('close'),
          title: `${t('close')} (Esc)`,
          onMouseDown: (event) => { event.preventDefault() },
          onClick: () => { store.closeBar() },
        }, h(IconClose))),
      )
    }

    const TRIGGER_CSS = `
.dsh-chat-find-trigger {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: 28px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
.dsh-chat-find-trigger:hover {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent));
}
.dsh-chat-find-trigger:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
`

    /** Header entry point so the feature is reachable without knowing the shortcut. */
    function FindTrigger({ t }) {
      return h(React.Fragment, null,
        h('style', { key: 'css' }, TRIGGER_CSS),
        h('button', {
          key: 'button',
          type: 'button',
          className: 'dsh-chat-find-trigger',
          'aria-label': t('title'),
          title: `${t('title')} (${keyHint})`,
          onClick: () => { store.openBar() },
        }, h(IconSearch, { size: 16 })))
    }

    /** Layout check used by the shortcut: only a rendered conversation can be searched. */
    function hasTranscript() {
      return transcript() !== null
    }

    return {
      inject: ['slots', 'locale', 'shortcuts'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en: DICTS.en, zh: DICTS.zh }))
        const t = ctx.locale.bind(NS)

        // The Web build only admits modified combinations, so its default is
        // Ctrl/Cmd+Alt+F there; the tooltip states the effective key.
        if (ctx.shortcuts.runtime !== 'desktop') keyHint = IS_MAC ? '⌘⌥F' : 'Ctrl+Alt+F'

        // The command shows up in Settings → Shortcuts and lets the user rebind
        // it. If registration is refused (for example a conflicting default),
        // the DOM fallback below keeps the shortcut working.
        ctx.effect(() => {
          try {
            return ctx.shortcuts.register({
              id: 'chat.find',
              label: () => t('title'),
              aliases: ['find in conversation', 'search conversation', 'find text'],
              defaults: {
                'desktop:macos': { code: 'KeyF', modifiers: ['primary'] },
                'desktop:windows': { code: 'KeyF', modifiers: ['primary'] },
                'desktop:linux': { code: 'KeyF', modifiers: ['primary'] },
                'web:macos': { code: 'KeyF', modifiers: ['primary', 'alt'] },
                'web:windows': { code: 'KeyF', modifiers: ['primary', 'alt'] },
              },
              regions: ['page', 'editable'],
              modals: [],
              resolve: () => (hasTranscript()
                ? { status: 'handled', run: () => { store.openBar() } }
                : { status: 'pass' }),
            })
          } catch (error) {
            console.warn('[chat-find] shortcut registration failed; using a local listener', error)
            const needsAlt = ctx.shortcuts.runtime !== 'desktop'
            const onKeyDown = (event) => {
              if (!(event.ctrlKey || event.metaKey) || event.shiftKey) return
              if (event.altKey !== needsAlt) return
              if (event.code !== 'KeyF' || !hasTranscript()) return
              event.preventDefault()
              store.openBar()
            }
            window.addEventListener('keydown', onKeyDown, true)
            return () => { window.removeEventListener('keydown', onKeyDown, true) }
          }
        })

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'dsh-chat-find',
          order: 40,
          locale: NS,
        }, FindBar))

        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'dsh-chat-find.trigger',
          order: 4,
          locale: NS,
        }, FindTrigger))

        ctx.effect(() => () => { store.dispose() })
      },
    }
  },
})
