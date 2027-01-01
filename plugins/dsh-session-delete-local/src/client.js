// dsh-session-delete-local: CLIENT half (slim local fork).
//
// A sidebar "..." menu item opens one shared delete dialog. The dialog uses
// plain React elements + DSH theme tokens only: no @deepseek-ai/dsh-client-store
// or @deepseek-ai/dsh-client-ui-primitives imports.
window.__ModuleLoader__.load({
  id: 'dsh-session-delete-local',
  factory: (require) => {
    const React = require('react')
    const { useCallback, useEffect, useState, useSyncExternalStore } = React

    const ITEM_SLOT = 'sidebar.workspaces.session.menu.item'
    const ROW_ID = 'dsh-session-delete'
    const OVERLAY_SLOT = 'shell.overlay'
    const DIALOG_ID = 'dsh-session-delete-dialog'

    // --- locale ------------------------------------------------------------------

    const NS = 'dsh-session-delete'

    const zhDict = {
      'dialog.title': '删除会话',
      'dialog.cancel': '取消',
      'dialog.confirm': '移入回收站',
      'dialog.deleting': '正在移入回收站…',
      'dialog.untitled': '未命名会话',
      'dialog.session': '会话：',
      'dialog.sessionId': '序列号：',
      'dialog.runningWarn': '⚠ 会话正在运行',
      'dialog.runningDesc': '该会话正在运行。删除会立即停止它及其子代理的任务，并将该会话和全部子代理会话移入回收站；进行中的操作将中断。',
      'dialog.deleteDesc': '将先停止该会话运行中的任务，再把它和全部子代理会话移入回收站（会话日志、统计与工作区记账）。之后可以在「设置 → 回收站」中恢复。',
      'dialog.failed': '删除失败',
      'menu.delete': '删除会话',
      'turn.delete': '删除本轮',
      'dialog.turnTitle': '删除本轮并移入回收站？',
      'dialog.turnConfirm': '移入回收站',
      'dialog.turnDeleting': '正在移入回收站…',
      'dialog.turnTarget': '目标轮次：',
      'dialog.turnDesc': '该轮的用户消息、步骤、工具调用与回答将移入回收站并从会话日志中移除，后续轮次保留并自动顺延编号；可在「设置 → 回收站」恢复。若会话正在生成，会先停止当前工作。',
      'dialog.turnFailed': '删除本轮失败',
      'trash.button': '回收站',
      'trash.title': '回收站',
      'trash.desc': '移入回收站的会话和单轮记录可在这里恢复；彻底删除后无法恢复。',
      'trash.turnPrefix': '删除轮次：',
      'trash.empty': '回收站是空的',
      'trash.loading': '加载中…',
      'trash.restore': '恢复',
      'trash.restoring': '恢复中…',
      'trash.purge': '彻底删除',
      'trash.purgeConfirm': '彻底删除后无法恢复，确定删除这个回收站条目吗？',
      'trash.clear': '清空回收站',
      'trash.clearConfirm': '确定清空回收站吗？所有条目将被永久删除，无法恢复。',
      'trash.confirm': '确认',
      'trash.cancel': '取消',
      'trash.close': '关闭',
      'trash.sessions': '个会话',
      'trash.failed': '操作失败',
      'trash.untitled': '未命名会话',
      'trash.refresh': '刷新',
    }

    const enDict = {
      'dialog.title': 'Delete session',
      'dialog.cancel': 'Cancel',
      'dialog.confirm': 'Move to Recycle Bin',
      'dialog.deleting': 'Moving to Recycle Bin…',
      'dialog.untitled': 'Untitled session',
      'dialog.session': 'Session: ',
      'dialog.sessionId': 'Session ID: ',
      'dialog.runningWarn': '⚠ Session is running',
      'dialog.runningDesc': 'This session is running. Deleting it will immediately stop its task and its subagents\', then move this session and all of its subagent sessions to the recycle bin; work in progress will be interrupted.',
      'dialog.deleteDesc': 'This will stop the session\'s running work, then move it and all of its subagent sessions to the recycle bin (session log, statistics and workspace accounting). You can restore them later from Settings → Recycle Bin.',
      'dialog.failed': 'Delete failed',
      'menu.delete': 'Delete session',
      'turn.delete': 'Delete this turn',
      'dialog.turnTitle': 'Delete this turn and move it to the Recycle Bin?',
      'dialog.turnConfirm': 'Move to Recycle Bin',
      'dialog.turnDeleting': 'Moving to Recycle Bin…',
      'dialog.turnTarget': 'Target turn: ',
      'dialog.turnDesc': 'All messages, steps, tool calls and the answer of this turn are moved to the Recycle Bin and removed from the session log. Later turns are kept and renumbered; you can restore it from Settings → Recycle Bin. If the session is generating, its current work is stopped first.',
      'dialog.turnFailed': 'Delete turn failed',
      'trash.button': 'Recycle Bin',
      'trash.title': 'Recycle Bin',
      'trash.desc': 'Deleted sessions and turns can be restored here. Permanent deletion cannot be undone.',
      'trash.turnPrefix': 'Deleted turn: ',
      'trash.empty': 'The recycle bin is empty',
      'trash.loading': 'Loading…',
      'trash.restore': 'Restore',
      'trash.restoring': 'Restoring…',
      'trash.purge': 'Delete permanently',
      'trash.purgeConfirm': 'Permanent deletion cannot be undone. Delete this recycle-bin entry?',
      'trash.clear': 'Empty Recycle Bin',
      'trash.clearConfirm': 'Empty the recycle bin? All entries will be permanently deleted and cannot be restored.',
      'trash.confirm': 'Confirm',
      'trash.cancel': 'Cancel',
      'trash.close': 'Close',
      'trash.sessions': 'session(s)',
      'trash.failed': 'Operation failed',
      'trash.untitled': 'Untitled session',
      'trash.refresh': 'Refresh',
    }

    const metaStyle = {
      color: 'var(--dsw-alias-label-secondary, #8a8a8e)',
      fontSize: 13,
      lineHeight: '20px',
      margin: '0 0 10px',
      overflow: 'hidden',
      textOverflow: 'ellipsis',
    }

    const warnStyle = {
      color: 'var(--dsw-alias-state-warn-primary, #f5a524)',
      fontSize: 13,
      lineHeight: '20px',
      margin: '0 0 10px',
    }

    const errStyle = {
      color: 'var(--dsw-alias-state-error-primary, #e5484d)',
      fontSize: 12,
      lineHeight: '16px',
      marginTop: 8,
    }

    const statusStyle = {
      color: 'var(--dsw-alias-label-secondary, #8a8a8e)',
      fontSize: 12,
      lineHeight: '16px',
      marginTop: 8,
    }

    const menuItemStyle = {
      display: 'flex',
      alignItems: 'center',
      gap: 8,
      width: '100%',
      boxSizing: 'border-box',
      padding: '8px 10px',
      border: 0,
      borderRadius: 8,
      background: 'transparent',
      color: 'var(--dsw-alias-state-error-primary, #e5484d)',
      font: 'inherit',
      fontSize: 13,
      lineHeight: '20px',
      textAlign: 'left',
      cursor: 'pointer',
    }

    const overlayStyle = {
      position: 'fixed',
      inset: 0,
      zIndex: 2147483000,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: 24,
      background: 'var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.24))',
      backdropFilter: 'var(--dsw-mask-blur, blur(2px))',
      pointerEvents: 'auto',
    }

    const dialogStyle = {
      width: 'min(400px, 100%)',
      maxHeight: 'calc(100vh - 32px)',
      overflow: 'auto',
      boxSizing: 'border-box',
      padding: '0 0 24px',
      borderRadius: 'var(--dsw-radius-panel, 16px)',
      background: 'var(--dsw-alias-bg-layer-2, #1b1b1c)',
      color: 'var(--dsw-alias-label-primary, inherit)',
      border: 0,
      boxShadow: 'var(--dsw-elevation-prominent, 0 12px 40px rgba(0, 0, 0, 0.35))',
    }

    const TURN_DELETE_CSS = `
.dsdl-turn-del {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin: 0;
  padding: 2px 4px;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #8a8a8e);
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
  opacity: .35;
  transition: opacity .15s ease, color .15s ease;
}
.dsdl-turn-del:hover, .dsdl-turn-del:focus-visible {
  opacity: 1;
  color: var(--dsw-alias-state-error-primary, #e5484d);
}
.dsdl-turn-del:focus-visible {
  outline: 2px solid var(--dsw-alias-state-error-primary, #e5484d);
  outline-offset: 2px;
}
@media (max-width: 640px) { .dsdl-turn-del__label { display: none; } }
@media (prefers-reduced-motion: reduce) { .dsdl-turn-del { transition: none; } }
`

    // --- tiny shared snapshot store (replaces @deepseek-ai/dsh-client-store) ------

    let deleteRequest = null
    const deleteRequestListeners = new Set()
    const setDeleteRequest = (value) => {
      deleteRequest = value
      for (const listener of deleteRequestListeners) listener()
    }
    const subscribeDeleteRequest = (listener) => {
      deleteRequestListeners.add(listener)
      return () => { deleteRequestListeners.delete(listener) }
    }
    const getDeleteRequest = () => deleteRequest
    const useDeleteRequest = () => useSyncExternalStore(subscribeDeleteRequest, getDeleteRequest, getDeleteRequest)

    // --- shared delete flow -------------------------------------------------------

    function deleteSessionViaHost(sessionId) {
      return fetch('/__session-delete/delete', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      }).then(async (res) => {
        let data = {}
        try { data = await res.json() } catch { /* empty body reads as {} */ }
        if (!res.ok || !data.ok) throw new Error(data.error || `delete failed (HTTP ${res.status})`)
      })
    }

    async function deleteTurnViaHost(sessionId, turn) {
      const res = await fetch('/__session-delete/delete-turn', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-dsh-session-delete': 'delete-turn',
        },
        body: JSON.stringify({ sessionId, turn }),
      })
      let data = {}
      try { data = await res.json() } catch { /* empty body */ }
      if (!res.ok || data.ok !== true) {
        const error = data?.error
        throw new Error(typeof error === 'string' ? error : error?.message || `delete turn failed (HTTP ${res.status})`)
      }
      return data
    }

    async function trashApi(path, options) {
      const res = await fetch(path, options)
      let data = {}
      try { data = await res.json() } catch { /* empty body */ }
      if (!res.ok || !data.ok) throw new Error(data.error || `request failed (HTTP ${res.status})`)
      return data
    }
    const trashPost = (path, body) => trashApi(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    })
    const fetchTrashEntries = () => trashApi('/__session-delete/trash/list')

    // --- primitive replacements ---------------------------------------------------

    function TrashIcon({ size = 14 }) {
      return React.createElement('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      }, [
        React.createElement('path', { key: 'lid', d: 'M3 6h18' }),
        React.createElement('path', { key: 'top', d: 'M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2' }),
        React.createElement('path', { key: 'body', d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }),
        React.createElement('path', { key: 'l1', d: 'M10 11v6' }),
        React.createElement('path', { key: 'l2', d: 'M14 11v6' }),
      ])
    }

    function DialogButton({ variant, disabled, onClick, children }) {
      const base = {
        boxSizing: 'border-box',
        height: 36,
        padding: '0 14px',
        borderRadius: 'var(--dsw-radius-md, 10px)',
        font: 'inherit',
        fontSize: 14,
        lineHeight: '22px',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.4 : 1,
      }
      const style = variant === 'primary'
        ? {
            ...base,
            border: 0,
            background: 'var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #4176e6))',
            color: 'var(--dsw-alias-label-primary-foreground, #fff)',
          }
        : {
            ...base,
            border: '.5px solid transparent',
            boxShadow: 'inset 0 0 0 var(--dsh-hairline-width, .5px) var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.35))',
            background: 'transparent',
            color: 'var(--dsw-alias-label-primary, inherit)',
          }
      return React.createElement('button', {
        type: 'button',
        style,
        disabled,
        onClick,
        onMouseEnter: (event) => {
          if (disabled) return
          event.currentTarget.style.background = variant === 'primary'
            ? 'var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, #3a6ad4))'
            : 'var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12))'
        },
        onMouseLeave: (event) => {
          event.currentTarget.style.background = variant === 'primary'
            ? 'var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, #4176e6))'
            : 'transparent'
        },
      }, children)
    }

    function apply(ctx) {
      const sessions = ctx.get('sessions')
      const uiWorkspace = ctx.get('uiWorkspace')
      const t = ctx.locale.bind(NS)

      const deleteSession = async (sessionId) => {
        // "Current" is the main-view retain, the same signal SessionTree and
        // uiWorkspace use; read it before the row disappears from the list.
        const wasCurrent = (sessions.list.getSnapshot().byId[sessionId]?.retainedBy.mainView ?? 0) > 0
        await deleteSessionViaHost(sessionId)
        sessions.handleSessionRemoved(sessionId)
        // Archive ends in exactly this call: it releases the mainView reference
        // and the persisted selection, so the Conversation falls back to no
        // Session instead of starting a new one.
        if (wasCurrent) uiWorkspace.clearMain()
      }

      const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
      const nextFrame = () => new Promise((resolve) => {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve())
        else setTimeout(resolve, 16)
      })

      const visibleConversationScroll = () => {
        const candidates = [...document.querySelectorAll('[data-conversation-scroll]')]
        return candidates.find((el) => el.getClientRects().length > 0 && el.clientHeight > 0) ?? null
      }

      const captureScroll = () => {
        const el = visibleConversationScroll()
        if (!el) return null
        return {
          top: el.scrollTop,
          left: el.scrollLeft,
          max: Math.max(0, el.scrollHeight - el.clientHeight),
        }
      }

      // Resyncing replaces the event window in the same Session object. Keep the
      // viewport at the pixel offset the user had (clamping only if the removed
      // turn made the document shorter); do not clear/reopen the main view.
      const restoreScroll = async (saved, session) => {
        if (saved === null) return
        // At the tail the resynced view is already pinned to the new floor;
        // the normal follow-tail policy keeps it there with no wait required.
        const wasAtEnd = saved.top >= saved.max - 2
        if (wasAtEnd) return
        await nextFrame()
        await nextFrame()

        // If the reader had paged into older history, resync starts again from
        // the newest window. Add those older pages back through the public
        // Session API until the saved offset exists in the rebuilt document.
        if (session && typeof session.loadOlder === 'function') {
          for (let page = 0; page < 12; page += 1) {
            const el = visibleConversationScroll()
            if (el && Math.max(0, el.scrollHeight - el.clientHeight) >= saved.top - 1) break
            const beforeHeight = el === null ? -1 : el.scrollHeight
            try {
              await session.loadOlder()
            } catch {
              break
            }
            let changed = false
            for (let frame = 0; frame < 40; frame += 1) {
              await nextFrame()
              const now = visibleConversationScroll()
              if (now !== null && now.scrollHeight !== beforeHeight) { changed = true; break }
            }
            if (!changed) break
          }
        }

        // Restore the reading offset. A reader scrolled away from the tail has
        // already handed scroll ownership to the saved-position policy, so a
        // few confirm frames are enough; no long settling delay is needed.
        let held = 0
        let lastHeight = -1
        for (let frame = 0; frame < 24; frame += 1) {
          await nextFrame()
          const el = visibleConversationScroll()
          if (!el) { held = 0; continue }
          const max = Math.max(0, el.scrollHeight - el.clientHeight)
          const target = Math.min(saved.top, max)
          if (Math.abs(el.scrollTop - target) > 0.5) el.scrollTop = target
          if (Math.abs(el.scrollLeft - saved.left) > 0.5) el.scrollLeft = saved.left
          const settled = el.scrollHeight === lastHeight && Math.abs(el.scrollTop - target) <= 1
          if (settled) {
            held += 1
            if (held >= 3) break
          } else {
            held = 0
          }
          lastHeight = el.scrollHeight
        }
      }

      const resyncSessionInPlace = async (sessionId) => {
        const binding = typeof sessions?.binding === 'function' ? sessions.binding(sessionId) : undefined
        const session = binding?.session
        if (!session || typeof session.resync !== 'function') {
          console.warn('Session delete: in-place resync is not available in this host')
          return null
        }
        let lastError
        for (let attempt = 0; attempt < 20; attempt += 1) {
          try {
            await session.resync()
            return session
          } catch (error) {
            lastError = error
            await delay(150 + attempt * 50)
          }
        }
        console.warn('Session delete: in-place resync failed:', lastError)
        return null
      }

      // Single-turn deletion rewrites the log. Resync only this Session's
      // history in place; never refresh the sidebar list or remount the page.
      const deleteTurn = async (sessionId, turn) => {
        const savedScroll = captureScroll()
        await deleteTurnViaHost(sessionId, turn)
        const stillCurrent = (sessions.list.getSnapshot().byId[sessionId]?.retainedBy.mainView ?? 0) > 0
          || uiWorkspace?.selection?.getSnapshot?.().sessionId === sessionId
        if (!stillCurrent) return
        const session = await resyncSessionInPlace(sessionId)
        if (session) await restoreScroll(savedScroll, session)
      }

      ctx.effect(() => ctx.locale.register(NS, { zh: zhDict, en: enDict }))
      ctx.effect(() => {
        const style = document.createElement('style')
        style.textContent = TURN_DELETE_CSS
        document.head.appendChild(style)
        return () => style.remove()
      }, 'session-delete: turn delete styles')

      const dialogInjected = () => ({ sessions, deleteSession, deleteTurn })

      ctx.slots.inject(ITEM_SLOT, () => ctx.slots.register({
        name: ITEM_SLOT,
        id: ROW_ID,
        order: 900,
        locale: NS,
      }, DeleteSessionMenuItem))
      ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
        name: 'conversation.chat.turnTail',
        id: 'dsh-session-delete-turn',
        order: 900,
        locale: NS,
      }, DeleteTurnTail))
      ctx.slots.inject(OVERLAY_SLOT, () => ctx.slots.register({
        name: OVERLAY_SLOT,
        id: DIALOG_ID,
        order: 100,
        locale: NS,
        inject: dialogInjected,
      }, DeleteSessionDialog))
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: 'session-trash',
        order: 45,
        label: () => t('trash.title'),
      }, ({ size }) => React.createElement(TrashIcon, { size: size || 16 })))
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'session-trash',
        order: 45,
        label: () => t('trash.title'),
        locale: NS,
        inject: () => ({ resyncSession: resyncSessionInPlace }),
      }, TrashSettingsSection))
    }

    // --- menu item -----------------------------------------------------------------

    function DeleteSessionMenuItem({ sessionId, useMenuOpenState, t }) {
      const [, setMenuOpen] = useMenuOpenState()
      return React.createElement('button', {
        type: 'button',
        role: 'menuitem',
        style: menuItemStyle,
        onMouseEnter: (e) => { e.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12))' },
        onMouseLeave: (e) => { e.currentTarget.style.background = 'transparent' },
        onClick: () => {
          setMenuOpen(false)
          setDeleteRequest({ sessionId })
        },
      }, [
        React.createElement(TrashIcon, { key: 'icon', size: 14 }),
        React.createElement('span', { key: 'label' }, t('menu.delete')),
      ])
    }

    // --- per-turn delete action ---------------------------------------------------

    function DeleteTurnTail({ turn, sessionId, t }) {
      if (!sessionId || turn?.status !== 'closed' || !Number.isInteger(turn.turn)) return null
      const label = t('turn.delete')
      return React.createElement('div', {
        style: { display: 'flex', justifyContent: 'flex-end', padding: '2px 8px 0' },
      }, React.createElement('button', {
        type: 'button',
        className: 'dsdl-turn-del',
        title: label,
        'aria-label': label,
        onClick: () => setDeleteRequest({ kind: 'turn', sessionId, turn: turn.turn }),
      }, [
        React.createElement(TrashIcon, { key: 'icon', size: 16 }),
        React.createElement('span', { key: 'label', className: 'dsdl-turn-del__label' }, label),
      ]))
    }

    // --- dialog ---------------------------------------------------------------------

    function DeleteSessionDialog({ sessions, deleteSession, deleteTurn, t }) {
      const request = useDeleteRequest()
      if (request === null) return null
      return React.createElement(DeleteConfirmForm, {
        key: request.kind === 'turn' ? `${request.sessionId}#turn-${request.turn}` : request.sessionId,
        request,
        sessions,
        deleteSession,
        deleteTurn,
        onSettle: () => setDeleteRequest(null),
        t,
      })
    }

    function DeleteConfirmForm({ request, sessions, deleteSession, deleteTurn, onSettle, t }) {
      const isTurn = request.kind === 'turn'
      const summary = sessions.list.getSnapshot().byId[request.sessionId]
      const name = summary?.title || summary?.displayTitle || t('dialog.untitled')
      const running = summary?.running === true
      const [deleting, setDeleting] = useState(false)
      const [error, setError] = useState(null)

      const close = useCallback(() => {
        if (deleting) return
        onSettle()
      }, [deleting, onSettle])

      useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key === 'Escape') close()
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [close])

      const confirm = useCallback(() => {
        setDeleting(true)
        setError(null)
        const performDelete = isTurn
          ? deleteTurn(request.sessionId, request.turn)
          : deleteSession(request.sessionId)
        performDelete.then(() => {
          setDeleting(false)
          onSettle()
        }).catch((reason) => {
          setDeleting(false)
          setError(reason instanceof Error ? reason.message : String(reason))
        })
      }, [deleteSession, deleteTurn, isTurn, onSettle, request.sessionId, request.turn])

      const title = isTurn ? t('dialog.turnTitle') : t('dialog.title')
      const description = isTurn ? t('dialog.turnDesc') : running ? t('dialog.runningDesc') : t('dialog.deleteDesc')
      const confirmLabel = isTurn ? t('dialog.turnConfirm') : t('dialog.confirm')
      const busyLabel = isTurn ? t('dialog.turnDeleting') : t('dialog.deleting')
      const failedLabel = isTurn ? t('dialog.turnFailed') : t('dialog.failed')

      return React.createElement('div', {
        key: 'backdrop',
        style: overlayStyle,
        onClick: (event) => {
          if (event.target === event.currentTarget) close()
        },
      }, React.createElement('div', {
        key: 'dialog',
        role: 'dialog',
        'aria-modal': true,
        'aria-labelledby': 'session-delete-title',
        'aria-describedby': 'session-delete-desc',
        style: dialogStyle,
        onClick: (event) => event.stopPropagation(),
      }, [
        React.createElement('div', { key: 'header', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '22px 24px 12px' } }, [
          React.createElement('h2', {
            key: 'title',
            id: 'session-delete-title',
            style: { margin: 0, fontSize: 16, lineHeight: '24px', fontWeight: 500, color: 'var(--dsw-alias-label-primary, inherit)' },
          }, title),
          React.createElement('button', {
            key: 'close',
            type: 'button',
            'aria-label': t('dialog.cancel'),
            disabled: deleting,
            onClick: close,
            style: {
              width: 28,
              height: 28,
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              border: 0,
              borderRadius: 'var(--dsw-radius-sm, 8px)',
              background: 'transparent',
              color: 'var(--dsw-alias-label-secondary, #8a8a8e)',
              fontSize: 18,
              lineHeight: '18px',
              cursor: deleting ? 'default' : 'pointer',
              opacity: deleting ? 0.5 : 1,
            },
            onMouseEnter: (event) => {
              if (!deleting) event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12))'
            },
            onMouseLeave: (event) => {
              event.currentTarget.style.background = 'transparent'
            },
          }, '×'),
        ]),
        React.createElement('p', {
          key: 'desc',
          id: 'session-delete-desc',
          style: { margin: 0, padding: '0 24px', fontSize: 14, lineHeight: '22px', color: 'var(--dsw-alias-label-primary, inherit)' },
        }, description),
        React.createElement('div', { key: 'body', style: { display: 'flex', flexDirection: 'column', minWidth: 0, marginTop: 8, padding: '0 24px' } }, [
          React.createElement('div', { key: 'meta', style: metaStyle },
            isTurn ? t('dialog.turnTarget') : t('dialog.session'),
            isTurn ? String(request.turn) : name,
            React.createElement(React.Fragment, null,
              React.createElement('br'),
              t('dialog.sessionId'), request.sessionId)),
          running ? React.createElement('div', { key: 'warn', style: warnStyle }, t('dialog.runningWarn')) : null,
          deleting ? React.createElement('div', { key: 'busy', style: statusStyle }, busyLabel) : null,
          error ? React.createElement('div', { key: 'err', style: errStyle, role: 'alert' }, `${failedLabel}: ${error}`) : null,
        ]),
        React.createElement('div', { key: 'footer', style: { display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 8, marginTop: 20, padding: '0 24px' } }, [
          React.createElement(DialogButton, {
            key: 'cancel',
            variant: 'outline',
            disabled: deleting,
            onClick: close,
          }, t('dialog.cancel')),
          React.createElement(DialogButton, {
            key: 'confirm',
            variant: 'primary',
            disabled: deleting,
            onClick: confirm,
          }, deleting ? busyLabel : confirmLabel),
        ]),
      ]))
    }

    // --- recycle bin (settings section) --------------------------------------------

    function TrashSettingsSection({ t, resyncSession }) {
      const [entries, setEntries] = useState([])
      const [loading, setLoading] = useState(true)
      const [busy, setBusy] = useState(null)
      const [error, setError] = useState(null)
      const [confirm, setConfirm] = useState(null)

      const load = useCallback(async () => {
        setError(null)
        try {
          const data = await fetchTrashEntries()
          setEntries(Array.isArray(data.entries) ? data.entries : [])
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setLoading(false)
        }
      }, [])

      useEffect(() => {
        load()
      }, [load])

      const runAction = async (key, action) => {
        setBusy(key)
        setError(null)
        try {
          await action()
          setConfirm(null)
          await load()
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(null)
        }
      }
      const restoreEntry = (entry) => runAction(`restore:${entry.id}`, async () => {
        await trashPost('/__session-delete/trash/restore', { trashId: entry.id })
        if (entry.kind === 'turn' && typeof resyncSession === 'function') await resyncSession(entry.sessionId)
      })
      const purgeEntry = (id) => runAction(`purge:${id}`, () => trashPost('/__session-delete/trash/purge', { trashId: id }))
      const clearAll = () => runAction('clear', () => trashPost('/__session-delete/trash/clear', {}))

      const miniButton = (danger, disabled, onClick, label) => React.createElement('button', {
        type: 'button',
        disabled,
        onClick,
        style: {
          height: 28,
          padding: '0 10px',
          borderRadius: 'var(--dsw-radius-sm, 8px)',
          border: '.5px solid transparent',
          boxShadow: 'inset 0 0 0 var(--dsh-hairline-width, .5px) var(--dsw-alias-border-l3, rgba(128, 128, 128, 0.35))',
          background: 'transparent',
          color: danger ? 'var(--dsw-alias-state-error-primary, #e5484d)' : 'var(--dsw-alias-label-primary, inherit)',
          font: 'inherit',
          fontSize: 12,
          lineHeight: '18px',
          cursor: disabled ? 'default' : 'pointer',
          opacity: disabled ? 0.4 : 1,
          flex: 'none',
        },
        onMouseEnter: (event) => {
          if (!disabled) event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12))'
        },
        onMouseLeave: (event) => {
          event.currentTarget.style.background = 'transparent'
        },
      }, label)

      const confirmMessage = confirm?.kind === 'clear'
        ? t('trash.clearConfirm')
        : confirm?.kind === 'purge' ? t('trash.purgeConfirm') : ''

      const rows = entries.map((entry) => {
        const title = entry.title || entry.sessions?.[0]?.title || t('trash.untitled')
        const when = entry.createdAt ? new Date(entry.createdAt).toLocaleString() : ''
        const meta = entry.kind === 'turn'
          ? `${when}${when ? ' · ' : ''}${t('trash.turnPrefix')}${entry.turn}`
          : `${when}${when ? ' · ' : ''}${entry.sessionCount} ${t('trash.sessions')}`
        return React.createElement('div', {
          key: entry.id,
          style: {
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '12px 14px',
            borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.18))',
          },
        }, [
          React.createElement('div', { key: 'info', style: { minWidth: 0, flex: 1 } }, [
            React.createElement('div', {
              key: 'title',
              style: { fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-primary, inherit)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, title),
            React.createElement('div', {
              key: 'meta',
              style: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-secondary, #8a8a8e)', marginTop: 2 },
            }, meta),
          ]),
          React.createElement('div', { key: 'actions', style: { display: 'flex', gap: 8, flex: 'none' } }, [
            miniButton(false, Boolean(busy), () => restoreEntry(entry), busy === `restore:${entry.id}` ? t('trash.restoring') : t('trash.restore')),
            miniButton(true, Boolean(busy), () => setConfirm({ kind: 'purge', id: entry.id }), t('trash.purge')),
          ]),
        ])
      })

      return React.createElement('div', {
        style: { display: 'flex', flexDirection: 'column', gap: 12, padding: '8px 0' },
      }, [
        React.createElement('p', {
          key: 'desc',
          style: { margin: 0, fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary, #8a8a8e)' },
        }, t('trash.desc')),
        error ? React.createElement('div', { key: 'err', style: errStyle, role: 'alert' }, `${t('trash.failed')}: ${error}`) : null,
        rows.length > 0
          ? React.createElement('div', {
              key: 'list',
              style: {
                display: 'flex',
                flexDirection: 'column',
                borderRadius: 'var(--dsw-radius-md, 10px)',
                border: '1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.18))',
                overflow: 'hidden',
              },
            }, rows)
          : React.createElement('div', {
              key: 'empty',
              style: {
                padding: '18px 14px',
                fontSize: 13,
                lineHeight: '20px',
                color: 'var(--dsw-alias-label-secondary, #8a8a8e)',
                border: '1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.18))',
                borderRadius: 'var(--dsw-radius-md, 10px)',
              },
            }, loading ? t('trash.loading') : t('trash.empty')),
        confirm ? React.createElement('div', { key: 'confirm', style: { display: 'flex', flexDirection: 'column', gap: 10 } }, [
          React.createElement('div', {
            key: 'msg',
            style: { fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-state-warn-primary, #f5a524)' },
          }, confirmMessage),
          React.createElement('div', { key: 'actions', style: { display: 'flex', justifyContent: 'flex-end', gap: 8 } }, [
            React.createElement(DialogButton, {
              key: 'cancel',
              variant: 'outline',
              disabled: Boolean(busy),
              onClick: () => setConfirm(null),
            }, t('trash.cancel')),
            React.createElement(DialogButton, {
              key: 'ok',
              variant: 'primary',
              disabled: Boolean(busy),
              onClick: () => (confirm.kind === 'clear' ? clearAll() : purgeEntry(confirm.id)),
            }, t('trash.confirm')),
          ]),
        ]) : React.createElement('div', { key: 'footer', style: { display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: 8 } }, [
          rows.length > 0 ? React.createElement(DialogButton, {
            key: 'clear',
            variant: 'outline',
            disabled: Boolean(busy),
            onClick: () => setConfirm({ kind: 'clear' }),
          }, t('trash.clear')) : null,
          React.createElement(DialogButton, {
            key: 'refresh',
            variant: 'outline',
            disabled: Boolean(busy) || loading,
            onClick: () => { setLoading(true); load() },
          }, loading ? t('trash.loading') : t('trash.refresh')),
        ]),
      ])
    }

    return { apply, inject: ['slots', 'sessions', 'locale', 'uiWorkspace'] }
  },
})
