/**
 * dsh-usage-ledger — client half for the Web client.
 *
 * Registers the composer `conversation.composer.dock` ledger pill and a
 * `settings.section` page with the cross-Session general ledger. The pill reads
 * the Host's `usageLedger` projection; the settings page reads the authenticated
 * read-only Host route `/api/usage-ledger/ledger`. This half folds no Session
 * events and imports no Harness client package.
 *
 * @module dsh-usage-ledger/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-usage-ledger',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    // The floating panel escapes the composer's stacking context (the dock seat
    // is sticky at z-index 7, so an in-place panel can never paint over the
    // chat's "back to bottom" button at z-index 8).
    const reactDom = require('react-dom')

    /** One pill and its panel; the host's dock rows order by `order`. */
    const ENTRY = Object.freeze({ id: 'usage-ledger', order: 2 })
    const SETTINGS_ENTRY = Object.freeze({ id: 'usage-ledger', order: 80 })
    const LEDGER_URL = '/api/usage-ledger/ledger'
    const LEDGER_EVENTS_URL = '/api/usage-ledger/events'
    /** Keep the three-character 刷新中 state visible long enough to register. */
    const REFRESH_MIN_VISIBLE_MS = 520

    /** Component-owned styles for hover/press/keyframes; unmounting the page removes them. */
    const ledgerRefreshCss = [
      '.dslx-refresh-btn { -webkit-tap-highlight-color: transparent; }',
      '.dslx-refresh-btn:hover:not(:disabled) { background-color: var(--dsw-alias-interactive-bg-hover, #ffffff14); color: var(--dsw-alias-label-primary, #ededed); }',
      '.dslx-refresh-btn:active:not(:disabled) { transform: scale(0.96); }',
      '.dslx-refresh-btn:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary, #4c8dff); outline-offset: 2px; }',
      '.dslx-refresh-btn[data-busy="true"] { background-color: var(--dsw-alias-interactive-bg-hover, #ffffff14); color: var(--dsw-alias-label-primary, #ededed); cursor: progress; }',
      '.dslx-refresh-btn[data-busy="true"] .dslx-refresh-label { animation: dslx-refresh-breathe 900ms ease-in-out infinite; }',
      '@keyframes dslx-refresh-breathe { 0%, 100% { opacity: 0.58; } 50% { opacity: 1; } }',
      '@media (prefers-reduced-motion: reduce) { .dslx-refresh-btn { transition: none !important; } .dslx-refresh-btn:active:not(:disabled) { transform: none !important; } .dslx-refresh-btn[data-busy="true"] .dslx-refresh-label { animation: none; } }',
    ].join('\n')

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

    const ledgerStyles = {
      root: {
        display: 'flex', flexDirection: 'column', gap: '16px', width: '100%', minWidth: 0, padding: '8px 0',
        color: 'var(--dsw-alias-label-primary, #ededed)', fontFamily, fontSize: '13px', lineHeight: '20px',
      },
      header: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' },
      title: { margin: 0, fontSize: '18px', lineHeight: '28px', fontWeight: 500 },
      subtitle: { margin: '4px 0 0', fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary, #8b8b8b)' },
      refresh: {
        flexShrink: 0, boxSizing: 'border-box', height: '30px', width: '50px', padding: '0 12px', borderRadius: '8px',
        border: '0.5px solid var(--dsw-alias-border-l2, #ffffff1f)', background: 'transparent',
        color: 'var(--dsw-alias-label-secondary, #b4b4b4)', fontFamily, fontSize: '12px', lineHeight: '18px',
        textAlign: 'center', whiteSpace: 'nowrap', cursor: 'pointer',
        transition: 'width 180ms cubic-bezier(0.2, 0, 0, 1), background-color 160ms ease, color 160ms ease, border-color 160ms ease, transform 120ms ease',
      },
      headerActions: { flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: '10px' },
      syncStatus: { display: 'inline-flex', alignItems: 'center', gap: '5px', color: 'var(--dsw-alias-label-tertiary, #8b8b8b)', fontSize: '12px', lineHeight: '18px', whiteSpace: 'nowrap' },
      syncDot: { width: '6px', height: '6px', flexShrink: 0, borderRadius: '999px', background: 'currentColor' },
      summaryCard: {
        display: 'flex', flexDirection: 'column', gap: '12px', minWidth: 0, padding: '14px 16px',
        border: '0.5px solid var(--dsw-alias-settings-card-stroke, #ffffff1f)',
        borderRadius: 'var(--dsw-radius-xl, 12px)', background: 'var(--dsw-alias-settings-card-fill, transparent)',
      },
      summaryGrid: { display: 'flex', flexWrap: 'wrap', gap: '12px 24px', alignItems: 'flex-start' },
      summaryBlock: { display: 'flex', flexDirection: 'column', gap: '3px', minWidth: '112px', flex: '1 1 132px' },
      summaryLabel: { color: 'var(--dsw-alias-label-tertiary, #8b8b8b)', fontSize: '12px', lineHeight: '18px' },
      summaryValue: {
        color: 'var(--dsw-alias-label-primary, #ededed)', fontSize: '24px', lineHeight: '32px', fontWeight: 600,
        fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere',
      },
      summaryUnit: {
        marginLeft: '4px', fontSize: '13px', lineHeight: '20px', fontWeight: 500,
        color: 'var(--dsw-alias-label-tertiary, #8b8b8b)', letterSpacing: 0,
      },
      summaryNote: { color: 'var(--dsw-alias-label-tertiary, #8b8b8b)', fontSize: '12px', lineHeight: '18px' },
      divider: { height: 0, margin: 0, borderTop: '0.5px solid var(--dsw-alias-border-l2, #ffffff1f)' },
      bucketRow: { display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: '6px 10px', minWidth: 0 },
      bucketItem: { display: 'flex', flexDirection: 'column', gap: '1px', minWidth: 0 },
      bucketLabel: { color: 'var(--dsw-alias-label-tertiary, #8b8b8b)', fontSize: '11px', lineHeight: '16px' },
      bucketValue: {
        color: 'var(--dsw-alias-label-secondary, #b4b4b4)', fontSize: '12px', lineHeight: '18px',
        fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere',
      },
      section: { display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0 },
      sectionHeader: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' },
      sectionTitle: { margin: 0, fontSize: '14px', lineHeight: '22px', fontWeight: 500 },
      sectionHint: { color: 'var(--dsw-alias-label-tertiary, #8b8b8b)', fontSize: '12px', lineHeight: '18px' },
      list: { display: 'flex', flexDirection: 'column', gap: '8px', minWidth: 0 },
      card: {
        minWidth: 0, overflow: 'hidden',
        border: '0.5px solid var(--dsw-alias-settings-card-stroke, #ffffff1f)',
        borderRadius: 'var(--dsw-radius-xl, 12px)', background: 'var(--dsw-alias-settings-card-fill, transparent)',
      },
      button: {
        display: 'flex', alignItems: 'center', gap: '10px', width: '100%', boxSizing: 'border-box',
        padding: '11px 14px', border: 'none', background: 'transparent', color: 'inherit', fontFamily,
        fontSize: '13px', lineHeight: '20px', textAlign: 'left', cursor: 'pointer',
      },
      chevron: {
        flexShrink: 0, width: '18px', height: '20px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        color: 'var(--dsw-alias-label-secondary, #b4b4b4)',
      },
      cardMain: { display: 'flex', flexDirection: 'column', gap: '2px', flex: '1 1 auto', minWidth: 0 },
      titleLine: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 },
      cardTitle: {
        minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        color: 'var(--dsw-alias-label-primary, #ededed)', fontWeight: 500,
      },
      badge: {
        flexShrink: 0, padding: '0 6px', borderRadius: '999px',
        border: '0.5px solid var(--dsw-alias-border-l2, #ffffff1f)',
        color: 'var(--dsw-alias-label-tertiary, #8b8b8b)', fontSize: '11px', lineHeight: '17px',
      },
      cardSub: {
        minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        color: 'var(--dsw-alias-label-tertiary, #8b8b8b)', fontSize: '12px', lineHeight: '18px',
      },
      cardCost: { flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '1px', fontVariantNumeric: 'tabular-nums' },
      cardCostMain: { color: 'var(--dsw-alias-label-primary, #ededed)', fontWeight: 600 },
      cardCostSub: { color: 'var(--dsw-alias-label-tertiary, #8b8b8b)', fontSize: '12px', lineHeight: '18px' },
      details: {
        display: 'flex', flexDirection: 'column', gap: '10px', minWidth: 0, padding: '11px 14px 12px',
        borderTop: '0.5px solid var(--dsw-alias-border-l2, #ffffff1f)',
      },
      detailsNote: { color: 'var(--dsw-alias-label-tertiary, #8b8b8b)', fontSize: '12px', lineHeight: '18px' },
      turns: {
        display: 'flex', flexDirection: 'column', gap: 0, maxHeight: '280px', overflowY: 'auto', minWidth: 0,
        padding: '0 10px', border: '0.5px solid var(--dsw-alias-border-l2, #ffffff1f)', borderRadius: '8px',
      },
      turn: {
        display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0, padding: '8px 0',
        borderBottom: '0.5px solid var(--dsw-alias-border-l2, #ffffff1f)',
      },
      turnLast: { borderBottom: 'none' },
      turnVoided: { opacity: 0.62 },
      turnTop: { display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: '10px' },
      turnName: { color: 'var(--dsw-alias-label-secondary, #b4b4b4)', fontVariantNumeric: 'tabular-nums' },
      turnCost: { flexShrink: 0, color: 'var(--dsw-alias-label-primary, #ededed)', fontVariantNumeric: 'tabular-nums', fontWeight: 500 },
      turnMeta: { color: 'var(--dsw-alias-label-tertiary, #8b8b8b)', fontSize: '12px', lineHeight: '18px', overflowWrap: 'anywhere' },
      message: {
        padding: '12px 14px', border: '0.5px solid var(--dsw-alias-border-l2, #ffffff1f)', borderRadius: '12px',
        color: 'var(--dsw-alias-label-tertiary, #8b8b8b)', fontSize: '12px', lineHeight: '19px', overflowWrap: 'anywhere',
      },
      error: { color: 'var(--dsw-alias-label-danger, #ff7676)' },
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
     * Four decimals keeps 0.0001 CNY visible; a smaller non-zero amount widens to
     * the ledger's six decimals instead of being rounded into a fake zero.
     * Trailing zeros are trimmed so a round amount does not read as noise.
     */
    function moneyText(amount) {
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return '—'
      if (amount === 0) return '0.00'
      const trimmed = (digits) => {
        const fixed = amount.toFixed(digits)
        const cut = fixed.replace(/0+$/u, '').replace(/\.$/u, '')
        return cut.length > 0 && cut !== '0' ? cut : null
      }
      // 0.000036 is a real cost: fall through to six decimals rather than show 0.
      return trimmed(4) ?? trimmed(6) ?? amount.toFixed(6)
    }

    /** `{amount, currency}` → "¥0.0035"; null when the Turn is unpriced. */
    function money(cost) {
      if (cost === undefined || cost === null || typeof cost.amount !== 'number') return null
      return `${currencySymbol(cost.currency)}${moneyText(cost.amount)}`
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
      'max-tokens': '达到输出上限',
      blocked: '已阻止',
      forked: '已分叉',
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

      // Session totals arrive priced per currency from the Host, which prices every
      // settled Turn; the shipped detail rows are only the newest twenty.
      const moneyTotal = costsText(ledger?.costs)
      const moneyLabel = moneyTotal ?? '—'
      const unpricedTurns = typeof ledger?.unpriced === 'number' ? ledger.unpriced : 0
      const buckets = bucketCells(totals)
      // Unpriced sessions still show their token volume, so the pill stays useful
      // before any price table is configured.
      const label =
        moneyTotal === null && tokensTotal !== undefined
          ? `费用 ${moneyLabel} · ${compact(tokensTotal)} tok`
          : `费用 ${moneyLabel}`
      const unpricedNote =
        unpricedTurns === 0
          ? null
          : `${unpricedTurns} 轮未计价：该路由没配价目，或这一轮跨了多个模型；在 profile 的 cordis.patch.yml 里按 id 覆盖 config.prices 即可补上，改完重启按新价重算。`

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

    /** Split a compact token count into its number and smaller display unit (亿/万). */
    function tokenParts(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return { number: '—', unit: '' }
      function trimmed(value, digits) {
        const fixed = value.toFixed(digits)
        return fixed.indexOf('.') < 0 ? fixed : fixed.replace(/0+$/u, '').replace(/\.$/u, '')
      }
      if (value >= 100000000) return { number: trimmed(value / 100000000, 2), unit: '亿' }
      if (value >= 10000) return { number: trimmed(value / 10000, 1), unit: '万' }
      return { number: String(Math.round(value)), unit: '' }
    }

    /** 12345678 -> readable compact count; full precision stays in titles. */
    function tokenText(value) {
      const parts = tokenParts(value)
      return parts.unit.length === 0 ? parts.number : parts.number + ' ' + parts.unit
    }

    /** Full grouped count, used for accessible titles and exact audit detail. */
    function fullCount(value) {
      return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('zh-CN') : '—'
    }

    /** Local date and time, minute precision, stable width for a ledger row. */
    function dateTimeText(value) {
      const date = value instanceof Date ? value : new Date(value)
      if (Number.isNaN(date.getTime())) return '—'
      function pad(number) { return String(number).padStart(2, '0') }
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' '
        + pad(date.getHours()) + ':' + pad(date.getMinutes())
    }

    function durationText(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
      if (value < 1000) return Math.round(value) + ' 毫秒'
      if (value < 60000) return (value / 1000).toFixed(1) + ' 秒'
      const minutes = Math.floor(value / 60000)
      const seconds = Math.round((value % 60000) / 1000)
      return minutes + ' 分 ' + seconds + ' 秒'
    }

    /** A cost summary array ([{currency,amount}]) can carry more than one currency. */
    function costsText(costs) {
      if (!Array.isArray(costs) || costs.length === 0) return null
      return costs.map((cost) => currencySymbol(cost.currency) + moneyText(cost.amount)).join(' + ')
    }

    function shortSessionId(id) {
      if (typeof id !== 'string' || id.length === 0) return '未知'
      const bare = id.startsWith('session-') ? id.slice(8) : id
      return bare.length > 8 ? bare.slice(0, 8) : bare
    }

    function sessionLabel(session, deleted) {
      if (typeof session.title === 'string' && session.title.length > 0) return session.title
      const id = shortSessionId(session.id)
      if (deleted) return session.origin === 'subagent' ? '已删除子代理 ' + id : '已删除会话 ' + id
      return session.origin === 'subagent' ? '子代理 ' + id : '会话 ' + id
    }

    /** Larger stroke chevron for Session disclosure; replaces the tiny ▸/▾ glyphs. */
    function ExpandChevron(props) {
      const open = props.open === true
      return h('span', {
        style: ledgerStyles.chevron,
        'aria-hidden': true,
        'data-usage-ledger-chevron': open ? 'open' : 'closed',
      }, h('svg', {
        width: 18,
        height: 18,
        viewBox: '0 0 20 20',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      }, h('path', { d: open ? 'M5 7.5l5 5 5-5' : 'M7.5 5l5 5-5 5' })))
    }

    /** Four disjoint buckets, shown identically for a Session and the deleted bin. */
    function TokenBuckets(props) {
      const cells = bucketCells(props.tokens)
      if (cells.length === 0) return null
      return h(
        'div',
        { style: ledgerStyles.bucketRow, 'data-usage-ledger-buckets': '' },
        cells.map((cell) =>
          h(
            'div',
            { style: ledgerStyles.bucketItem, key: cell[0] },
            h('span', { style: ledgerStyles.bucketLabel }, cell[0]),
            h(
              'span',
              { style: ledgerStyles.bucketValue, title: fullCount(cell[1]) + ' token' },
              tokenText(cell[1]),
            ),
          ),
        ),
      )
    }

    function TotalSummary(props) {
      const totals = props.totals
      const tokens = totals.tokens
      const totalCost = costsText(totals.costs)
      const rate = cacheRate(tokens)
      const unpricedNote = totals.unpriced > 0 ? ' · ' + totals.unpriced + ' 轮未计价' : ''
      const voidedNote = totals.voidedTurnCount > 0 ? ' · 已冲减 ' + totals.voidedTurnCount + ' 轮' : ''
      const inputTokens = tokens.uncachedInput + tokens.cacheRead + tokens.cacheWrite
      const totalParts = tokenParts(tokens.total)
      return h(
        'section',
        { style: ledgerStyles.summaryCard, 'data-usage-ledger-summary': '' },
        [
          h('div', { style: ledgerStyles.summaryGrid, key: 'grid' }, [
            h('div', { style: ledgerStyles.summaryBlock, key: 'cost' }, [
              h('span', { style: ledgerStyles.summaryLabel }, '全部费用'),
              h('span', { style: ledgerStyles.summaryValue, 'data-usage-ledger-total-cost': '' }, totalCost === null ? '—' : totalCost),
              h('span', { style: ledgerStyles.summaryNote, 'data-usage-ledger-voided-note': '' }, '含已删除会话' + unpricedNote + voidedNote),
            ]),
            h('div', { style: ledgerStyles.summaryBlock, key: 'tokens' }, [
              h('span', { style: ledgerStyles.summaryLabel }, '总 token'),
              h('span', { style: ledgerStyles.summaryValue, title: fullCount(tokens.total) + ' token' }, [
                totalParts.number,
                totalParts.unit.length === 0
                  ? null
                  : h('span', { style: ledgerStyles.summaryUnit, key: 'unit' }, totalParts.unit),
              ]),
              h('span', { style: ledgerStyles.summaryNote }, '输入 ' + tokenText(inputTokens) + ' · 输出 ' + tokenText(tokens.output)),
            ]),
            h('div', { style: ledgerStyles.summaryBlock, key: 'turns' }, [
              h('span', { style: ledgerStyles.summaryLabel }, '总轮次'),
              h('span', { style: ledgerStyles.summaryValue }, fullCount(totals.turnCount)),
              h('span', { style: ledgerStyles.summaryNote }, totals.activeSessionCount + ' 个现存会话 · ' + totals.deletedSessionCount + ' 个已删除会话'),
            ]),
          ]),
          h('div', { style: ledgerStyles.divider, key: 'divider' }),
          h(TokenBuckets, { tokens, key: 'buckets' }),
          rate === null
            ? null
            : h('div', { style: ledgerStyles.summaryNote, key: 'rate' }, '整体缓存命中率 ' + rate + '%'),
        ],
      )
    }

    function TurnDetail(props) {
      const row = props.row
      const voided = row.voided === true
      const parts = []
      if (Array.isArray(row.routes) && row.routes.length > 0) parts.push(row.routes.join(' + '))
      const reason = reasonLabel(row.reason)
      if (reason !== null) parts.push(reason)
      const duration = durationText(row.durationMs)
      if (duration !== null) parts.push('耗时 ' + duration)
      const rate = cacheRate(row.tokens)
      const bucketLine = row.tokens === undefined || row.tokens === null
        ? null
        : '未缓存输入 ' + tokenText(row.tokens.uncachedInput)
          + ' · 缓存命中 ' + tokenText(row.tokens.cacheRead)
          + ' · 缓存写入 ' + tokenText(row.tokens.cacheWrite)
          + ' · 输出 ' + tokenText(row.tokens.output)
      const baseStyle = props.last === true ? Object.assign({}, ledgerStyles.turn, ledgerStyles.turnLast) : ledgerStyles.turn
      return h(
        'div',
        {
          style: voided ? Object.assign({}, baseStyle, ledgerStyles.turnVoided) : baseStyle,
          'data-usage-ledger-turn': row.turn === null || row.turn === undefined ? '?' : String(row.turn),
          'data-usage-ledger-voided': voided ? 'true' : undefined,
        },
        [
          h('div', { style: ledgerStyles.turnTop, key: 'top' }, [
            h('span', { style: ledgerStyles.turnName, key: 'name' }, '第 ' + (row.turn ?? '?') + ' 轮 · ' + dateTimeText(row.at) + (voided ? ' · 已冲减' : '')),
            h('span', { style: ledgerStyles.turnCost, key: 'cost', title: row.cost && row.cost.priceFrom ? '价目自 ' + dateTimeText(row.cost.priceFrom) : undefined }, money(row.cost) ?? '—'),
          ]),
          h('div', { style: ledgerStyles.turnMeta, key: 'route' }, parts.length > 0 ? parts.join(' · ') : '路由未记录'),
          h('div', { style: ledgerStyles.turnMeta, key: 'tokens' },
            tokenText(row.tokens === undefined ? undefined : row.tokens.total) + ' token'
            + (rate === null ? '' : ' · 缓存命中率 ' + rate + '%')),
          bucketLine === null ? null : h('div', { style: ledgerStyles.turnMeta, key: 'buckets' }, bucketLine),
        ],
      )
    }

    function SessionDetails(props) {
      const session = props.session
      const rate = cacheRate(session.tokens)
      const notes = ['共 ' + session.turnCount + ' 轮']
      if (rate !== null) notes.push('缓存命中率 ' + rate + '%')
      if (session.unpriced > 0) notes.push(session.unpriced + ' 轮未计价')
      if (session.voidedTurnCount > 0) notes.push(session.voidedTurnCount + ' 轮已冲减')
      notes.push('最新轮次在上')
      return h(
        'div',
        { style: ledgerStyles.details, 'data-usage-ledger-details': session.id },
        [
          h(TokenBuckets, { tokens: session.tokens, key: 'buckets' }),
          h('div', { style: ledgerStyles.detailsNote, key: 'note' }, notes.join(' · ')),
          h(
            'div',
            { style: ledgerStyles.turns, key: 'turns', 'data-usage-ledger-turns': '' },
            session.turns.map((row, index) =>
              h(TurnDetail, {
                row,
                last: index === session.turns.length - 1,
                key: String(row.turn) + '@' + String(row.at) + '#' + index,
              }),
            ),
          ),
        ],
      )
    }

    function SessionCard(props) {
      const session = props.session
      const expanded = props.expanded === true
      const cost = costsText(session.costs)
      const badges = []
      if (session.origin === 'subagent') badges.push('子代理')
      if (session.unpriced > 0) badges.push(session.unpriced + ' 轮未计价')
      if (session.voidedTurnCount > 0) badges.push('已冲减 ' + session.voidedTurnCount + ' 轮')
      const subtitleParts = [session.turnCount + ' 轮']
      if (session.cwd) subtitleParts.push(session.cwd)
      if (session.lastAt) subtitleParts.push('最近 ' + dateTimeText(session.lastAt))
      const subtitle = subtitleParts.join(' · ')
      return h(
        'div',
        {
          style: ledgerStyles.card,
          'data-usage-ledger-session': session.id,
          'data-usage-ledger-deleted-session': props.deleted === true ? '' : undefined,
        },
        [
          h(
            'button',
            {
              type: 'button',
              style: ledgerStyles.button,
              'aria-expanded': expanded,
              onClick: props.onToggle,
              'data-usage-ledger-session-toggle': session.id,
              key: 'button',
            },
            [
              h(ExpandChevron, { open: expanded, key: 'chevron' }),
              h('span', { style: ledgerStyles.cardMain, key: 'main' }, [
                h('span', { style: ledgerStyles.titleLine, key: 'titleLine' }, [
                  h('span', { style: ledgerStyles.cardTitle, key: 'title', title: session.title ?? session.id }, sessionLabel(session, props.deleted === true)),
                  ...badges.map((badge, index) => h('span', { style: ledgerStyles.badge, key: 'badge-' + String(index) }, badge)),
                ]),
                h('span', { style: ledgerStyles.cardSub, key: 'sub', title: subtitle }, subtitle),
              ]),
              h('span', { style: ledgerStyles.cardCost, key: 'cost' }, [
                h('span', { style: ledgerStyles.cardCostMain, key: 'value' }, cost === null ? '—' : cost),
                h('span', { style: ledgerStyles.cardCostSub, key: 'tokens', title: fullCount(session.tokens.total) + ' token' }, tokenText(session.tokens.total) + ' token'),
              ]),
            ],
          ),
          expanded ? h(SessionDetails, { session, key: 'details' }) : null,
        ],
      )
    }

    function DeletedSection(props) {
      const deleted = props.deleted
      const open = props.expanded === true
      if (deleted.sessionCount === 0) {
        return h('section', { style: ledgerStyles.section, 'data-usage-ledger-deleted': '' }, [
          h('div', { style: ledgerStyles.sectionHeader, key: 'header' }, [
            h('h3', { style: ledgerStyles.sectionTitle, key: 'title' }, '已删除'),
            h('span', { style: ledgerStyles.sectionHint, key: 'hint' }, '暂无已删除会话的消耗记录'),
          ]),
          h('div', { style: ledgerStyles.message, key: 'empty' }, '暂无已删除会话的消耗记录。'),
        ])
      }
      const cost = costsText(deleted.costs)
      const badges = [h('span', { style: ledgerStyles.badge, key: 'count' }, deleted.sessionCount + ' 个会话')]
      if (deleted.unpriced > 0) badges.push(h('span', { style: ledgerStyles.badge, key: 'unpriced' }, deleted.unpriced + ' 轮未计价'))
      if (deleted.voidedTurnCount > 0) badges.push(h('span', { style: ledgerStyles.badge, key: 'voided' }, '已冲减 ' + deleted.voidedTurnCount + ' 轮'))
      return h('section', { style: ledgerStyles.section, 'data-usage-ledger-deleted': '' }, [
        h('div', { style: ledgerStyles.sectionHeader, key: 'header' }, [
          h('h3', { style: ledgerStyles.sectionTitle, key: 'title' }, '已删除'),
          h('span', { style: ledgerStyles.sectionHint, key: 'hint' }, '已删除会话的消耗全部统一归入此栏'),
        ]),
        h('div', { style: ledgerStyles.card, key: 'card' }, [
          h(
            'button',
            {
              type: 'button',
              style: ledgerStyles.button,
              'aria-expanded': open,
              onClick: props.onToggle,
              'data-usage-ledger-deleted-toggle': '',
              key: 'button',
            },
            [
              h(ExpandChevron, { open, key: 'chevron' }),
              h('span', { style: ledgerStyles.cardMain, key: 'main' }, [
                h('span', { style: ledgerStyles.titleLine, key: 'titleLine' }, [
                  h('span', { style: ledgerStyles.cardTitle, key: 'title' }, '已删除会话'),
                  ...badges,
                ]),
                h('span', { style: ledgerStyles.cardSub, key: 'sub' }, '共 ' + deleted.turnCount + ' 轮 · 账本记录不随会话删除而消失'),
              ]),
              h('span', { style: ledgerStyles.cardCost, key: 'cost' }, [
                h('span', { style: ledgerStyles.cardCostMain, key: 'value' }, cost === null ? '—' : cost),
                h('span', { style: ledgerStyles.cardCostSub, key: 'tokens', title: fullCount(deleted.tokens.total) + ' token' }, tokenText(deleted.tokens.total) + ' token'),
              ]),
            ],
          ),
          open
            ? h('div', { style: ledgerStyles.details, key: 'details', 'data-usage-ledger-deleted-details': '' }, [
                h(TokenBuckets, { tokens: deleted.tokens, key: 'buckets' }),
                h('div', { style: ledgerStyles.detailsNote, key: 'note' }, '这 ' + deleted.sessionCount + ' 个已删除会话的消耗统一计入本栏；展开某个会话可查看逐轮明细。'),
                h('div', { style: ledgerStyles.list, key: 'sessions' }, deleted.sessions.map((session) =>
                  h(SessionCard, {
                    session,
                    deleted: true,
                    expanded: props.expandedIds[session.id] === true,
                    onToggle: () => props.onToggleSession(session.id),
                    key: session.id,
                  }),
                )),
              ])
            : null,
        ]),
      ])
    }

    /**
     * Settings navigation glyph: a ruled ledger page with two visible amount
     * rows. Inherits the host's currentColor so light and dark themes follow the
     * shell without a separate asset or icon dependency.
     */
    function LedgerIcon(props) {
      const size = typeof props?.size === 'number' && props.size > 0 ? props.size : 16
      const strokeWidth = props?.active === true ? 2 : 1.7
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        'data-usage-ledger-icon': '',
      }, [
        h('rect', { x: 4, y: 3.5, width: 16, height: 17, rx: 2.5, key: 'frame' }),
        h('path', { d: 'M4 8.5h16', key: 'rule' }),
        h('path', { d: 'M9.5 8.5v12', key: 'column' }),
        h('path', { d: 'M13 12.25h3.75M13 15.75h3.75', key: 'rows' }),
        h('path', { d: 'M6.6 12.25h.01M6.6 15.75h.01', key: 'ticks' }),
      ])
    }

    /**
     * Pure view used by the settings section and its tests. Data arrives from the
     * Host, while only open/closed UI state is local.
     */
    function LedgerSettingsView(props) {
      const state = props.state ?? {}
      const phase = state.phase ?? 'loading'
      const report = state.report ?? null
      const error = state.error ?? null
      const expanded = props.expanded ?? {}
      const busy = phase === 'loading' || phase === 'refreshing'
      const refreshLabel = phase === 'loading' ? '正在读取…' : phase === 'refreshing' ? '刷新中' : phase === 'error' ? '重试' : '刷新'
      // Explicit widths make the two-character → three-character change animatable.
      const refreshWidth = phase === 'refreshing' ? '62px' : phase === 'loading' ? '86px' : '50px'
      const refreshStyle = Object.assign({}, ledgerStyles.refresh, { width: refreshWidth, opacity: busy ? 0.9 : 1 })
      const pushState = props.pushState ?? 'connecting'
      const pushLive = pushState === 'live'
      const pushLabel = pushLive
        ? '变更推送：已连接'
        : pushState === 'offline'
          ? '变更推送：重连中…'
          : pushState === 'unsupported'
            ? '变更推送：不可用，可手动刷新'
            : '变更推送：连接中…'
      const pushDotColor = pushLive ? { color: 'var(--dsw-alias-state-success-primary, #32c48d)' } : null
      const children = [
        h('style', { key: 'refresh-css' }, ledgerRefreshCss),
        h('div', { style: ledgerStyles.header, key: 'header' }, [
          h('div', { style: { minWidth: 0 }, key: 'heading' }, [
            h('h2', { style: ledgerStyles.title, key: 'title' }, '总账本'),
            h('p', { style: ledgerStyles.subtitle, key: 'subtitle' }, '按会话统计全部已结算轮次的 token 与费用；删除的会话统一归入「已删除」栏。'),
          ]),
          h('div', { style: ledgerStyles.headerActions, key: 'actions' }, [
            h('span', {
              style: pushDotColor === null ? ledgerStyles.syncStatus : Object.assign({}, ledgerStyles.syncStatus, pushDotColor),
              role: 'status',
              title: pushLive ? '总账本数据变更时会自动刷新' : '连接断开后会自动重连，也可以手动刷新',
              'data-usage-ledger-push': pushState,
              key: 'push',
            }, [
              h('span', { style: ledgerStyles.syncDot, 'aria-hidden': true, key: 'dot' }),
              h('span', { key: 'label' }, pushLabel),
            ]),
            h('button', {
              type: 'button',
              className: 'dslx-refresh-btn',
              style: refreshStyle,
              onClick: () => { if (typeof props.onRefresh === 'function') props.onRefresh() },
              disabled: busy,
              'aria-busy': busy,
              'data-busy': busy ? 'true' : 'false',
              'data-usage-ledger-refresh': '',
              key: 'refresh',
            }, h('span', { className: 'dslx-refresh-label', key: 'label' }, refreshLabel)),
          ]),
        ]),
      ]
      if (error !== null) {
        children.push(h('div', {
          style: Object.assign({}, ledgerStyles.message, ledgerStyles.error),
          role: 'alert',
          'data-usage-ledger-error': '',
          key: 'error',
        }, error + (report === null ? '' : '（当前显示上次读取的数据）')))
      }
      if (report === null) {
        children.push(h('div', { style: ledgerStyles.message, 'aria-live': 'polite', key: 'empty' },
          phase === 'error' ? '暂时无法读取总账本，请重试。' : '正在读取总账本…'))
        return h('section', {
          style: ledgerStyles.root,
          'data-usage-ledger-settings': '',
          'data-usage-ledger-state': phase,
        }, children)
      }

      const sessions = Array.isArray(report.sessions) ? report.sessions : []
      const deleted = report.deleted ?? {
        sessionCount: 0, turnCount: 0, tokens: emptyReportedTokens(), costs: [], unpriced: 0, sessions: [],
      }
      const deletedOpen = expanded.__deleted__ === true
      const deletedSessionExpanded = Object.create(null)
      for (const [key, value] of Object.entries(expanded)) {
        if (key.startsWith('deleted:') && value === true) deletedSessionExpanded[key.slice(8)] = true
      }
      children.push(h(TotalSummary, { totals: report.totals, key: 'summary' }))
      if (report.skippedRows > 0) {
        children.push(h('div', { style: ledgerStyles.detailsNote, key: 'skipped' }, '已跳过账本文件中 ' + report.skippedRows + ' 条无法解析的记录。'))
      }
      if (typeof report.timezone === 'string' && report.timezone.length > 0) {
        // Price windows and bare dates are resolved in this zone, so it belongs on screen.
        children.push(h('div', { style: ledgerStyles.detailsNote, key: 'timezone' }, '计价时区：' + report.timezone))
      }
      children.push(h('section', { style: ledgerStyles.section, key: 'active', 'data-usage-ledger-active': '' }, [
        h('div', { style: ledgerStyles.sectionHeader, key: 'header' }, [
          h('h3', { style: ledgerStyles.sectionTitle, key: 'title' }, '现存会话'),
          h('span', { style: ledgerStyles.sectionHint, key: 'hint' }, sessions.length + ' 个 · 按最近记账时间排序'),
        ]),
        sessions.length === 0
          ? h('div', { style: ledgerStyles.message, key: 'empty' }, '还没有现存会话的用量记录。')
          : h('div', { style: ledgerStyles.list, key: 'list' }, sessions.map((session) =>
              h(SessionCard, {
                session,
                expanded: expanded['active:' + session.id] === true,
                onToggle: () => props.onToggle('active:' + session.id),
                key: session.id,
              }),
            )),
      ]))
      children.push(h(DeletedSection, {
        deleted,
        expanded: deletedOpen,
        expandedIds: deletedSessionExpanded,
        onToggle: () => props.onToggle('__deleted__'),
        onToggleSession: (id) => props.onToggle('deleted:' + id),
        key: 'deleted',
      }))
      return h('section', {
        style: ledgerStyles.root,
        'data-usage-ledger-settings': '',
        'data-usage-ledger-state': phase,
        'aria-busy': busy,
      }, children)
    }

    function emptyReportedTokens() {
      return { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 }
    }

    /** Settings section: fetch the authenticated Host report, keep expansion state local. */
    function LedgerSection() {
      const [state, setState] = React.useState({ phase: 'loading', report: null, error: null })
      const [expanded, setExpanded] = React.useState({})
      const [pushState, setPushState] = React.useState('connecting')
      const requestRef = React.useRef(0)
      const holdRef = React.useRef(0)
      const load = React.useCallback((minimumVisibleMs = 0) => {
        const sequence = requestRef.current + 1
        const startedAt = Date.now()
        const holdUntil = Math.max(startedAt + minimumVisibleMs, holdRef.current)
        requestRef.current = sequence
        setState((previous) => ({
          phase: previous.report === null ? 'loading' : 'refreshing',
          report: previous.report,
          error: null,
        }))
        // The API can answer in a few milliseconds. Commit the result only once
        // the three-character state has had time to paint (and its width transition run).
        const commitWhenVisible = (update) => {
          const remaining = holdUntil - Date.now()
          const commit = () => {
            if (requestRef.current === sequence) setState(update)
          }
          if (remaining > 0) window.setTimeout(commit, remaining)
          else commit()
        }
        if (typeof fetch !== 'function') {
          setState({ phase: 'error', report: null, error: '当前环境无法请求总账本。' })
          return
        }
        fetch(LEDGER_URL, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { Accept: 'application/json' },
        }).then((response) =>
          response.json().catch(() => null).then((payload) => {
            if (!response.ok) {
              const message = payload !== null && typeof payload === 'object' && typeof payload.error === 'string'
                ? payload.error
                : '读取总账本失败（' + String(response.status) + '）'
              throw new Error(message)
            }
            if (payload === null || typeof payload !== 'object') throw new Error('总账本返回了无效数据。')
            commitWhenVisible({ phase: 'ready', report: payload, error: null })
          }),
        ).catch((error) => {
          if (requestRef.current !== sequence) return
          commitWhenVisible((previous) => ({
            phase: previous.report === null ? 'error' : 'ready',
            report: previous.report,
            error: error instanceof Error ? error.message : String(error),
          }))
        })
      }, [])
      const manualRefresh = React.useCallback(() => {
        holdRef.current = Date.now() + REFRESH_MIN_VISIBLE_MS
        load(REFRESH_MIN_VISIBLE_MS)
      }, [load])
      React.useEffect(() => {
        load()
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onFocus = () => load()
        window.addEventListener('focus', onFocus)
        return () => {
          window.removeEventListener('focus', onFocus)
          requestRef.current += 1
        }
      }, [load])
      React.useEffect(() => {
        if (typeof EventSource !== 'function') {
          setPushState('unsupported')
          return undefined
        }
        let source
        try {
          source = new EventSource(LEDGER_EVENTS_URL, { withCredentials: true })
        } catch {
          setPushState('offline')
          return undefined
        }
        let disposed = false
        let openedBefore = false
        let pendingLoad = null
        const requestReload = () => {
          if (disposed || pendingLoad !== null) return
          pendingLoad = window.setTimeout(() => {
            pendingLoad = null
            if (!disposed) load()
          }, 180)
        }
        source.onopen = () => {
          if (disposed) return
          setPushState('live')
          // The first fetch is owned by the mount effect; a later open is a reconnect.
          if (openedBefore) requestReload()
          openedBefore = true
        }
        const onChange = () => requestReload()
        source.addEventListener('change', onChange)
        source.onerror = () => {
          if (!disposed) setPushState('offline')
        }
        return () => {
          disposed = true
          source.removeEventListener('change', onChange)
          source.close()
          if (pendingLoad !== null) {
            window.clearTimeout(pendingLoad)
            pendingLoad = null
          }
        }
      }, [load])
      const toggle = React.useCallback((key) => {
        setExpanded((previous) => {
          const next = Object.assign({}, previous)
          next[key] = next[key] !== true
          return next
        })
      }, [])
      return h(LedgerSettingsView, { state, expanded, pushState, onRefresh: manualRefresh, onToggle: toggle })
    }


    return {
      meta: {
        title: '用量账本',
        description: '底边栏 token 费用与本会话逐轮明细，并在设置里提供按会话统计、实时推送变更的总账本（含已删除归档）。',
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
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: SETTINGS_ENTRY.id,
              order: SETTINGS_ENTRY.order,
              label: () => '总账本',
            },
            LedgerSection,
          ),
        )
        ctx.slots.inject('settings.section.icon', () =>
          ctx.slots.register(
            {
              name: 'settings.section.icon',
              id: SETTINGS_ENTRY.id,
            },
            LedgerIcon,
          ),
        )
      },
      __internals: { LedgerSettingsView, LedgerIcon, ExpandChevron, tokenText, tokenParts, costsText, dateTimeText, shortSessionId },
    }
  },
})
