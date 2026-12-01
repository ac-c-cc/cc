/**
 * dsh-usage-ledger — client half for the Web client.
 *
 * Registers one `conversation.composer.dock` entry beside the built-in
 * `activity`/`usage` pills: a token total that opens the per-Turn ledger.
 * Rows arrive through the Host's `usageLedger` session projection, so this half
 * folds no session events and imports no Harness client package.
 *
 * @module dsh-usage-ledger/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-usage-ledger',
  factory(require) {
    const React = require('react')
    // The floating panel escapes the composer's stacking context (the dock seat
    // is sticky at z-index 7, so an in-place panel can never paint over the
    // chat's "back to bottom" button at z-index 8).
    const reactDom = require('react-dom')

    /** One pill and its panel; the host's dock rows order by `order`. */
    const ENTRY = Object.freeze({ id: 'usage-ledger', order: 2 })

    /** Same layer the app's own fixed popovers use (masks sit at 1000/1001). */
    const PANEL_LAYER = 1100

    const canPortal =
      typeof document !== 'undefined' &&
      document !== null &&
      reactDom !== undefined &&
      reactDom !== null &&
      typeof reactDom.createPortal === 'function'

    const fontFamily = 'inherit'

    const styles = {
      anchor: {
        position: 'relative',
        display: 'inline-flex',
        alignItems: 'center',
        fontFamily,
      },
      pill: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        height: '24px',
        padding: '0 8px',
        border: 'none',
        borderRadius: '8px',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary, #8b8b8b)',
        fontFamily,
        fontSize: '12px',
        lineHeight: '24px',
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      dot: {
        width: '6px',
        height: '6px',
        borderRadius: '999px',
        background: 'var(--dsw-alias-state-business-primary, #4c8dff)',
      },
      panel: {
        position: 'absolute',
        left: 0,
        bottom: 'calc(100% + 6px)',
        zIndex: 40,
        boxSizing: 'border-box',
        minWidth: '296px',
        maxWidth: '336px',
        maxHeight: '44vh',
        overflowY: 'auto',
        padding: '10px 12px',
        borderRadius: '12px',
        border: '1px solid var(--dsw-alias-border-l2, #ffffff1f)',
        background: 'var(--dsw-alias-bg-overlay, #2b2b2b)',
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.32)',
        color: 'var(--dsw-alias-label-primary, #ededed)',
        fontFamily,
        fontSize: '12px',
        lineHeight: '18px',
        textAlign: 'left',
      },
      header: {
        display: 'flex',
        justifyContent: 'space-between',
        gap: '12px',
        marginBottom: '6px',
        color: 'var(--dsw-alias-label-tertiary, #8b8b8b)',
      },
      total: {
        fontVariantNumeric: 'tabular-nums',
        color: 'var(--dsw-alias-label-primary, #ededed)',
        fontWeight: 600,
      },
      buckets: {
        display: 'grid',
        gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
        gap: '2px 12px',
        padding: '6px 0 8px',
        marginBottom: '6px',
        borderBottom: '1px solid var(--dsw-alias-border-l2, #ffffff1f)',
        color: 'var(--dsw-alias-label-secondary, #b4b4b4)',
        fontVariantNumeric: 'tabular-nums',
      },
      list: {
        display: 'flex',
        flexDirection: 'column',
        gap: '4px',
        margin: 0,
        padding: 0,
        listStyle: 'none',
      },
      row: {
        display: 'flex',
        alignItems: 'baseline',
        justifyContent: 'space-between',
        gap: '10px',
        // One Turn stays one line: the amount never wraps below its Turn label.
        flexWrap: 'nowrap',
        fontVariantNumeric: 'tabular-nums',
      },
      rowTurn: {
        flexShrink: 0,
        whiteSpace: 'nowrap',
        color: 'var(--dsw-alias-label-primary, #ededed)',
      },
      rowMeta: {
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        color: 'var(--dsw-alias-label-tertiary, #8b8b8b)',
      },
      note: {
        color: 'var(--dsw-alias-label-tertiary, #8b8b8b)',
      },
    }

    const PANEL_MARGIN = 6
    const PANEL_VIEWPORT_MARGIN = 8

    /**
     * The panel is portaled to `<body>`, so it is positioned against the viewport
     * (`position: fixed`) using the pill's own box: bottom edge glued to the
     * pill's top edge, left edge aligned with the pill and clamped to the window.
     * @param anchorRect - `DOMRect` of the pill.
     */
    function floatingPanelStyle(anchorRect) {
      const viewportWidth = typeof window === 'undefined' ? 0 : window.innerWidth
      const viewportHeight = typeof window === 'undefined' ? 0 : window.innerHeight
      const panelWidth = 336
      const maxLeft = Math.max(PANEL_VIEWPORT_MARGIN, viewportWidth - panelWidth - PANEL_VIEWPORT_MARGIN)
      const left = Math.min(Math.max(PANEL_VIEWPORT_MARGIN, anchorRect.left), maxLeft)
      const bottom = Math.max(PANEL_VIEWPORT_MARGIN, viewportHeight - anchorRect.top + PANEL_MARGIN)
      return {
        ...styles.panel,
        position: 'fixed',
        top: 'auto',
        right: 'auto',
        left: `${Math.round(left)}px`,
        bottom: `${Math.round(bottom)}px`,
        zIndex: PANEL_LAYER,
      }
    }

    /** 1234 → "1.2k"; keeps the pill narrow without hiding magnitude. */
    function compact(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
      if (value < 1000) return String(Math.round(value))
      if (value < 100000) return `${(value / 1000).toFixed(1)}k`
      if (value < 1000000) return `${Math.round(value / 1000)}k`
      return `${(value / 1000000).toFixed(2)}M`
    }

    /** Cache share of one request's prompt; null without a denominator. */
    function cacheRate(tokens) {
      if (tokens === undefined || tokens === null) return null
      const prompt = (tokens.uncachedInput ?? 0) + (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0)
      if (prompt <= 0) return null
      return Math.round(((tokens.cacheRead ?? 0) / prompt) * 100)
    }

    /** Currency prefix of one price table; unknown codes stay readable. */
    function currencySymbol(currency) {
      if (currency === 'CNY') return '¥'
      if (currency === 'USD') return '$'
      return typeof currency === 'string' && currency.length > 0 ? `${currency} ` : ''
    }

    /**
     * One money figure at the ledger's micro-unit precision.
     * Four decimals keeps 0.0001 CNY visible; trailing zeros are trimmed so a
     * round amount does not read as noise.
     */
    function moneyText(amount) {
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return '—'
      if (amount === 0) return '0.00'
      const fixed = amount.toFixed(4)
      const trimmed = fixed.replace(/0+$/u, '').replace(/\.$/u, '')
      return trimmed.length > 0 && trimmed !== '0' ? trimmed : fixed
    }

    /** `{amount, currency}` → "¥0.0035"; null when the Turn is unpriced. */
    function money(cost) {
      if (cost === undefined || cost === null || typeof cost.amount !== 'number') return null
      return `${currencySymbol(cost.currency)}${moneyText(cost.amount)}`
    }

    /**
     * Sum the priced Turns of one view.
     * @returns `{ text, unpriced }`: the money text (or null when nothing is priced)
     * and how many Turns could not be priced.
     */
    function costSummary(turns) {
      let amount = 0
      let currency = ''
      let priced = 0
      let unpriced = 0
      for (const row of turns) {
        const cost = row.cost
        if (cost === undefined || cost === null || typeof cost.amount !== 'number') {
          unpriced += 1
          continue
        }
        amount += cost.amount
        if (priced === 0) currency = cost.currency
        priced += 1
      }
      return { text: priced === 0 ? null : `${currencySymbol(currency)}${moneyText(Math.round(amount * 1e6) / 1e6)}`, unpriced }
    }

    /** Bucket line of one Turn, reused by the header and each row. */
    function bucketCells(tokens) {
      if (tokens === undefined || tokens === null) return []
      return [
        ['未缓存输入', tokens.uncachedInput],
        ['缓存命中', tokens.cacheRead],
        ['缓存写入', tokens.cacheWrite],
        ['输出', tokens.output],
      ]
    }

    /**
     * Short local labels for the Turn's end reason: the row has to survive a
     * narrow panel on one line. `completed` is the boring case and is dropped;
     * an unknown reason is shown verbatim rather than guessed at.
     */
    const REASON_LABELS = {
      aborted: '已中止',
      interrupted: '已中断',
      cancelled: '已取消',
      canceled: '已取消',
      error: '出错',
      timeout: '超时',
      'max-steps': '步数上限',
      'max-turns': '轮次上限',
    }

    function reasonLabel(reason) {
      if (typeof reason !== 'string' || reason.length === 0) return null
      if (reason === 'completed') return null
      return REASON_LABELS[reason] ?? reason
    }

    /** The trailing token facts of one Turn; money is the leading figure now. */
    function rowTail(row) {
      const parts = []
      if (row.tokens !== undefined && row.tokens !== null) parts.push(`${compact(row.tokens.total)} tok`)
      const rate = cacheRate(row.tokens)
      if (rate !== null) parts.push(`缓存 ${rate}%`)
      // Which price period priced this Turn — the audit trail for a price change.
      if (row.cost !== null && row.cost !== undefined && typeof row.cost.priceFrom === 'string') {
        parts.push(`价目 ${row.cost.priceFrom.slice(0, 10)}`)
      }
      const reason = reasonLabel(row.reason)
      if (reason !== null) parts.push(reason)
      return parts.join(' · ')
    }

    /**
     * The dock entry. Reads the Host projection through the slot's selector hook,
     * so it renders nothing before the first settled Turn of the Session.
     * @param props - slot props: `useProjection` reads a client-visible unit.
     */
    function LedgerPill(props) {
      const useProjection = props.useProjection
      const ledger = typeof useProjection === 'function' ? useProjection('usageLedger') : undefined
      const usage = typeof useProjection === 'function' ? useProjection('tokenUsage') : undefined
      const [open, setOpen] = React.useState(false)
      const [hover, setHover] = React.useState(false)
      const rootRef = React.useRef(null)
      const panelRef = React.useRef(null)
      const [, redraw] = React.useState(0)

      React.useEffect(() => {
        if (!open) return undefined
        const close = () => setOpen(false)
        const onKey = (event) => {
          if (event.key === 'Escape') close()
        }
        const onPointer = (event) => {
          const root = rootRef.current
          const panel = panelRef.current
          const target = event.target
          // The panel lives in a body portal, so it is outside the pill's subtree.
          if (root !== null && root.contains(target)) return
          if (panel !== null && panel.contains(target)) return
          close()
        }
        const onResize = () => redraw((count) => count + 1)
        document.addEventListener('pointerdown', onPointer, true)
        document.addEventListener('keydown', onKey)
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('resize', onResize)
        }
        return () => {
          document.removeEventListener('pointerdown', onPointer, true)
          document.removeEventListener('keydown', onKey)
          if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
            window.removeEventListener('resize', onResize)
          }
        }
      }, [open])

      const turns = Array.isArray(ledger?.turns) ? ledger.turns : []
      const totals = ledger?.totals
      const fallbackTokens =
        usage === undefined || usage === null
          ? undefined
          : (usage.uncachedInputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + (usage.outputTokens ?? 0)
      const tokensTotal = typeof totals?.total === 'number' ? totals.total : fallbackTokens
      if (turns.length === 0 && tokensTotal === undefined) return null

      const summary = costSummary(turns)
      const moneyLabel = summary.text ?? '—'
      const buckets = bucketCells(totals)
      // Unpriced sessions still show their token volume, so the pill stays useful
      // before any price table is configured.
      const label =
        summary.text === null && tokensTotal !== undefined
          ? `费用 ${moneyLabel} · ${compact(tokensTotal)} tok`
          : `费用 ${moneyLabel}`
      const unpricedNote =
        summary.unpriced === 0
          ? null
          : `${summary.unpriced} 轮未计价：该路由没配价目，或这一轮跨了多个模型；在 profile 的 cordis.patch.yml 里按 id 覆盖 config.prices 即可补上，改完重启按新价重算。`

      const anchor = rootRef.current
      const anchorRect =
        anchor === null || typeof anchor.getBoundingClientRect !== 'function' ? null : anchor.getBoundingClientRect()
      // Measured at render time: the pill is already mounted when the panel opens.
      const panelStyle = anchorRect === null ? styles.panel : floatingPanelStyle(anchorRect)

      const panelNode = React.createElement(
        'div',
        {
          ref: panelRef,
          style: panelStyle,
          role: 'dialog',
          'aria-label': 'Token 费用账本',
          'data-usage-ledger-panel': '',
        },
        React.createElement(
          'div',
          { style: styles.header },
          React.createElement('span', null, '本会话费用'),
          React.createElement('span', { style: styles.total }, moneyLabel),
        ),
        turns.length === 0
          ? React.createElement(
              'div',
              { style: styles.note },
              '还没有已结算的轮次；完成一轮对话后这里会出现逐轮费用。',
            )
          : [
              React.createElement(
                'div',
                { style: styles.buckets, key: 'buckets' },
                buckets.map(([name, value]) => React.createElement('span', { key: name }, `${name} ${compact(value)}`)),
              ),
              React.createElement(
                'ul',
                { style: styles.list, key: 'rows' },
                turns
                  .slice()
                  .reverse()
                  .map((row) =>
                    React.createElement(
                      'li',
                      { style: styles.row, key: String(row.turn) },
                      React.createElement(
                        'span',
                        { style: styles.rowTurn },
                        `第 ${row.turn} 轮 · ${money(row.cost) ?? '—'}`,
                      ),
                      React.createElement('span', { style: styles.rowMeta }, rowTail(row)),
                    ),
                  ),
              ),
              unpricedNote === null
                ? null
                : React.createElement('div', { style: styles.note, key: 'unpriced' }, unpricedNote),
            ],
      )

      // A body portal keeps the panel above the chat's sticky overlays; without a
      // portal (SSR-ish test carriers) the in-place absolute panel still renders.
      const panel =
        open === false ? null : canPortal ? reactDom.createPortal(panelNode, document.body) : panelNode

      return React.createElement(
        'span',
        { ref: rootRef, style: styles.anchor, 'data-composer-stat': ENTRY.id },
        React.createElement(
          'button',
          {
            type: 'button',
            style: { ...styles.pill, background: hover ? 'var(--dsw-alias-interactive-bg-hover, #ffffff14)' : 'transparent' },
            'aria-haspopup': 'dialog',
            'aria-expanded': open,
            'aria-label': `Token 费用账本：本会话累计 ${moneyLabel}，点击查看逐轮明细`,
            title: 'token 费用账本',
            onClick: () => setOpen(!open),
            onMouseEnter: () => setHover(true),
            onMouseLeave: () => setHover(false),
          },
          React.createElement('span', { style: styles.dot, 'aria-hidden': true }),
          React.createElement('span', null, label),
        ),
        panel,
      )
    }

    return {
      meta: {
        title: '用量账本',
        description: '底边栏 token 费用：本会话费用累计与逐轮明细，按价目生效时间计价。',
      },
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: ENTRY.id,
              order: ENTRY.order,
            },
            LedgerPill,
          ),
        )
      },
    }
  },
})