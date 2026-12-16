import { localeTag, t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Archive,
  Bot,
  CalendarClock,
  RotateCcw,
  Check,
  ChevronDown,
  Edit3,
  ExternalLink,
  FolderPlus,
  Folders,
  KanbanSquare,
  MessageSquare,
  MessageSquarePlus,
  MessagesSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Pin,
  Plus,
  Trash2,
  X,
  Zap,
} from 'lucide-react'
import { railFlyoutPosition } from '../lib/sidebar.js'
import { listedTopics, topicTotals } from '../lib/state-view.js'
import ProjectAvatar from './ProjectAvatar.jsx'
import {
  EMPTY_TOPIC_STATS,
  isTopicRunning,
  projectTopicCount,
  scopeTopics,
  topicCardStats,
  topicOwnership,
  topicStatsTitle,
} from '../lib/topic-scope.js'

/**
 * #38 Unified left sidebar (aligned with the legacy plugin's Sidebar):
 * 252px expanded column / 68px icon rail on desktop, off-canvas drawer (always expanded) on mobile.
 * Rows keep their icon on one x in both states; the rail shows a name tooltip to the right of the aside
 * and turns the project / topic lists into two flyout entries.
 */
export default function Sidebar({
  update,
  navItems,
  settingsItem,
  view,
  projects,
  topics,
  todos,
  activeProjectId,
  activeTopicId,
  rail,
  isMobile,
  mobileOpen,
  confirmDeleteTopicId,
  onToggleRail,
  onCloseMobile,
  onNavigate,
  onSelectProject,
  onSelectTopic,
  onCreateTopic,
  onOpenCreateTodo,
  onAddProject,
  onEditProject,
  onCreateAgent,
  onCreateSchedule,
  onDeleteTopic,
  onOpenSearch,
  topicScope = 'all',
  onChangeTopicScope,
  onAssignTopic,
  onPinTopic,
  onArchiveTopic,
  showArchived = false,
  onToggleShowArchived,
  topicPage = null,
  todoCounts = null,
  onLoadMoreTopics,
}) {
  const isRail = Boolean(rail) && !isMobile
  const updateLabel = update?.updateAvailable === true && translate('updates.badge', { version: update.latestVersion })
  const asideRef = useRef(null)
  const [projectsOpen, setProjectsOpen] = useState(false)
  const [tip, setTip] = useState(null)
  const [railMenu, setRailMenu] = useState(null) // { kind: 'projects' | 'topics', left, top }
  const menuRef = useRef(null)
  // #80 「归属到项目」 popover: { topicId, left, top } anchored to the ownership badge.
  const [assignMenu, setAssignMenu] = useState(null)
  const assignRef = useRef(null)
  // #87 Right-click menu on a topic row: { topicId, left, top }. Desktop rows only show pin + delete on hover;
  // 「归属…」 and the Autopilot state live here (touch keeps all controls visible in the row).
  const [ctxMenu, setCtxMenu] = useState(null)
  const ctxRef = useRef(null)
  // Unified `+ 新建` menu anchored to the single top create trigger (topic / todo / project / agent / schedule).
  const [newMenu, setNewMenu] = useState(null) // null | { left, top, width }
  const newBtnRef = useRef(null)
  const newMenuRef = useRef(null)

  // #80 The topic list no longer follows the selected project: default scope 'all' shows every live topic,
  // 'project' shows this project's topics + the unassigned ones (never hidden).
  const effectiveScope = topicScope === 'project' && activeProjectId ? 'project' : 'all'
  // #59 rows = the kernel's page (referenced-only rows are for lookups); archived rows trail in their own group
  // when 「显示已归档」 is on. Counts come from the page totals, not from the rows loaded so far.
  const pageTopics = useMemo(() => listedTopics(topics), [topics])
  const topicRows = useMemo(
    () => scopeTopics(pageTopics, { scope: effectiveScope, activeProjectId, projects }),
    [pageTopics, effectiveScope, activeProjectId, projects],
  )
  const archivedRows = useMemo(() => (showArchived ? pageTopics.filter(t => t.archived) : []), [pageTopics, showArchived])
  const liveTopics = useMemo(() => pageTopics.filter(t => !t.archived), [pageTopics])
  const totals = topicPage ? topicTotals({ topics, page: { topics: topicPage } }) : topicTotals({ topics })
  const liveTotal = Math.max(totals.live, liveTopics.length)
  const statsByTopic = useMemo(() => {
    const map = topicCardStats(todos)
    // done/closed cards may be paged out: total and done come from the kernel's counts when it sent them.
    for (const [tid, c] of Object.entries(todoCounts?.byTopic || {})) {
      const cur = map.get(tid) || { active: 0, human: 0, done: 0, total: 0 }
      map.set(tid, { ...cur, done: Number(c.done || 0), total: Math.max(cur.total, Number(c.total || 0)) })
    }
    return map
  }, [todos, todoCounts])
  const activeProjectObj = projects.find(p => p.id === activeProjectId) || null
  const activeProjectLabel = activeProjectObj ? (activeProjectObj.displayName || activeProjectObj.name) : ''
  const projectScopeCount = Math.max(projectTopicCount(pageTopics, activeProjectId), Number(topicPage?.byProject?.[activeProjectId] || 0))

  useEffect(() => {
    if (!mobileOpen || !isMobile) setProjectsOpen(false)
  }, [mobileOpen, isMobile])

  useEffect(() => {
    if (!assignMenu) return () => {}
    const onDown = e => {
      if (assignRef.current?.contains(e.target)) return
      if (e.target.closest?.('[data-assign-anchor]')) return
      setAssignMenu(null)
    }
    const onKey = e => {
      if (e.key === 'Escape') setAssignMenu(null)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [assignMenu])

  const openAssignAt = (tp, r) => {
    const width = 232
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8))
    const below = r.bottom + 4
    const top = below + 260 > window.innerHeight ? Math.max(8, r.top - 264) : below
    setAssignMenu({ topicId: tp.id, left, top, width })
  }

  const openAssignMenu = (tp, e) => {
    e.stopPropagation()
    if (assignMenu?.topicId === tp.id) {
      setAssignMenu(null)
      return
    }
    openAssignAt(tp, e.currentTarget.getBoundingClientRect())
  }

  useEffect(() => {
    if (!ctxMenu) return () => {}
    const close = () => setCtxMenu(null)
    const onDown = e => {
      if (ctxRef.current?.contains(e.target)) return
      close()
    }
    const onKey = e => {
      if (e.key === 'Escape') {
        close()
        return
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
      const items = [...(ctxRef.current?.querySelectorAll('[role="menuitem"]:not([aria-disabled="true"])') || [])]
      if (!items.length) return
      e.preventDefault()
      const i = items.indexOf(document.activeElement)
      const next = e.key === 'ArrowDown' ? (i + 1) % items.length : (i - 1 + items.length) % items.length
      items[next].focus()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', close, true)
    ctxRef.current?.querySelector('[role="menuitem"]:not([aria-disabled="true"])')?.focus()
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [ctxMenu])

  const openTopicContextMenu = (tp, e) => {
    e.preventDefault()
    e.stopPropagation()
    setAssignMenu(null)
    // Keyboard (ContextMenu key / Shift+F10) fires with clientX/Y = 0: anchor to the row instead.
    const r = e.currentTarget.getBoundingClientRect()
    const fromKeyboard = e.clientX === 0 && e.clientY === 0
    const x = fromKeyboard ? r.left + 24 : e.clientX
    const y = fromKeyboard ? r.bottom : e.clientY
    const width = 200
    const height = 204 // 5 items (#59 added 归档 / 恢复)
    const left = Math.max(8, Math.min(x, window.innerWidth - width - 8))
    const top = y + height + 8 > window.innerHeight ? Math.max(8, y - height) : y
    setCtxMenu({ topicId: tp.id, left, top, width })
  }

  useEffect(() => {
    if (!newMenu) return () => {}
    const onDown = e => {
      if (newMenuRef.current?.contains(e.target) || newBtnRef.current?.contains(e.target)) return
      setNewMenu(null)
    }
    const onKey = e => {
      if (e.key === 'Escape') {
        setNewMenu(null)
        newBtnRef.current?.focus?.()
      }
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [newMenu])

  const toggleNewMenu = e => {
    setTip(null)
    setRailMenu(null)
    if (newMenu) {
      setNewMenu(null)
      return
    }
    const rect = (e?.currentTarget || newBtnRef.current)?.getBoundingClientRect?.()
    if (!rect) return
    const width = 212
    const left = isRail
      ? Math.min(rect.right + 8, window.innerWidth - width - 8)
      : Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))
    const top = isRail
      ? Math.max(8, Math.min(rect.top, window.innerHeight - 230))
      : Math.min(rect.bottom + 6, window.innerHeight - 230)
    setNewMenu({ left, top, width })
  }

  const runNewAction = fn => () => {
    setNewMenu(null)
    onCloseMobile?.()
    fn?.()
  }

  const hideTip = useCallback(() => setTip(null), [])

  // Leaving the rail (or the drawer) closes any tooltip / flyout it owned.
  useEffect(() => {
    if (!isRail) {
      setTip(null)
      setRailMenu(null)
    }
  }, [isRail])

  useEffect(() => {
    if (!railMenu) return () => {}
    const onDown = e => {
      if (menuRef.current?.contains(e.target)) return
      if (e.target.closest?.('[data-rail-menu]')) return
      setRailMenu(null)
    }
    const onKey = e => {
      if (e.key === 'Escape') setRailMenu(null)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [railMenu])

  const showTipFor = el => {
    if (!isRail || railMenu || !el || !asideRef.current) return
    const label = el.getAttribute('data-tip')
    if (!label) return
    const pos = railFlyoutPosition(asideRef.current.getBoundingClientRect(), el.getBoundingClientRect(), window.innerHeight)
    setTip({ label, ...pos })
  }

  const onPointerOver = e => {
    const el = e.target.closest?.('[data-tip]')
    if (el && asideRef.current?.contains(el)) showTipFor(el)
    else if (tip) setTip(null)
  }

  const onFocusIn = e => {
    const el = e.target.closest?.('[data-tip]')
    if (el) showTipFor(el)
  }

  const openRailMenu = (kind, e) => {
    setTip(null)
    if (railMenu?.kind === kind) {
      setRailMenu(null)
      return
    }
    const pos = railFlyoutPosition(asideRef.current.getBoundingClientRect(), e.currentTarget.getBoundingClientRect(), window.innerHeight, { align: 'start' })
    setRailMenu({ kind, ...pos })
  }

  const closeAfter = fn => (...args) => {
    setRailMenu(null)
    fn?.(...args)
  }

  const tipAttr = label => (isRail ? { 'data-tip': label } : {})
  const runningTopics = liveTopics.filter(t => isTopicRunning(t, statsByTopic.get(t.id))).length
  const waitingTopics = liveTopics.filter(t => t.waiting).length

  const renderProjectRow = p => {
    const activeCount = todos.filter(t => t.projectId === p.id && !['done', 'closed'].includes(t.phase)).length
    const isSel = activeProjectId === p.id
    const label = p.displayName || p.name
    return (
      <div
        key={p.id}
        role="button"
        tabIndex={0}
        className={`ic-nav-item ${isSel ? 'active' : ''}`}
        title={translate('sidebar.selectAsTheDefaultProjectFor', { label })}
        onClick={() => onSelectProject(p.id)}
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onSelectProject(p.id)
          }
        }}
      >
        <span className="ic-nav-item-left">
          <span className="ic-sb-icon">
            <ProjectAvatar project={p} size="sm" />
          </span>
          <span className="ic-nav-item-label">{label}</span>
        </span>
        <span className="ic-nav-item-actions">
          {activeCount > 0 && <span className="ic-count-pill">{activeCount}</span>}
          <button
            type="button"
            className="ic-btn icon sm ghost ic-hover-action"
            title={translate('project.editProject')}
            aria-label={translate('sidebar.editProject', { label })}
            onClick={e => {
              e.stopPropagation()
              onEditProject(p)
            }}
          >
            <Edit3 size={12} />
          </button>
        </span>
      </div>
    )
  }

  // #59 Archived row: muted title, static 「已归档」 tail, one restore button (always visible: it is the only action).
  const renderArchivedRow = tp => {
    const isActive = activeTopicId === tp.id && view === 'workbench'
    const by = tp.archivedBy === 'auto' ? translate('sidebar.autoArchived') : translate('sidebar.manuallyArchived')
    const at = tp.archivedAt ? new Date(tp.archivedAt).toLocaleDateString(localeTag(), { timeZone: 'Asia/Shanghai' }) : ''
    return (
      <div
        key={tp.id}
        role="button"
        tabIndex={0}
        className={`ic-nav-item ic-topic-row is-archived ${isActive ? 'active' : ''}`}
        title={translate('sidebar.archivedHint', { title: tp.title, by, third: at ? ` · ${at}` : '' })}
        data-testid={`topic-row-${tp.id}`}
        data-topic-archived="true"
        aria-haspopup="menu"
        onClick={() => onSelectTopic(tp)}
        onContextMenu={e => openTopicContextMenu(tp, e)}
        onKeyDown={e => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onSelectTopic(tp)
          }
        }}
      >
        <span className="ic-topic-row-line">
          <span className="ic-nav-item-left">
            <span className="ic-sb-icon"><Archive size={12} strokeWidth={1.6} aria-hidden="true" /></span>
            <span className="ic-nav-item-label">{tp.title}</span>
          </span>
          <span className="ic-topic-tail">
            <button
              type="button"
              className="ic-btn sm ghost ic-topic-restore"
              title={translate('sidebar.restoreToTheTopOfActive')}
              aria-label={translate('sidebar.restoreTopic', { title: tp.title })}
              data-testid={`topic-restore-${tp.id}`}
              onClick={e => {
                e.stopPropagation()
                onArchiveTopic?.(tp, false)
              }}
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>{translate('common.restore')}</span>
            </button>
          </span>
        </span>
      </div>
    )
  }

  // #88 Topic row = one line: [pulse dot when running] title … [static tail] with a hover-only action group.
  // Static tail (always visible, in flow): 「未归属」 plain-text button (opens 「归属到项目」), 「待决」 badge, the
  // filled pin of a pinned topic. Action group (归属 / Autopilot / 删除 / 置顶): on a desktop pointer it is
  // absolutely positioned just left of the tail and fades in on hover / keyboard focus, so the title width never
  // changes, and (#87) only 删除 + 置顶 are drawn there — 归属 and the Autopilot state live in the row's
  // right-click menu; on touch / <=860px all four sit in flow and are always visible. Card stats are no longer drawn, only read
  // out (row title + ic-sr-only) — topicCardStats still drives isTopicRunning.
  const renderTopicRow = ({ topic: tp, unassignedTail }) => {
    if (tp.archived) return renderArchivedRow(tp)
    const isConfirm = confirmDeleteTopicId === tp.id
    const isActive = activeTopicId === tp.id && view === 'workbench'
    const stats = statsByTopic.get(tp.id) || EMPTY_TOPIC_STATS
    const running = isTopicRunning(tp, stats)
    const own = topicOwnership(tp, projects)
    const statsTitle = topicStatsTitle(stats)
    const assigned = own.kind === 'project'
    const runTitle = running ? (stats.active > 0 ? translate('sidebar.activeCards', { active: stats.active }) : translate('sidebar.leadSessionRunning')) : ''
    const pinButton = (
      // #77 Pin toggle: a real button. Pinned = filled pin in heading ink, always visible (it explains why the
      // topic sits at the top); unpinned = outline pin inside the hover-only action group.
      <button
        type="button"
        className={`ic-btn icon sm ghost ic-topic-pin ${tp.pinned ? 'is-pinned' : ''}`}
        title={tp.pinned ? translate('sidebar.unpin') : translate('sidebar.pinTopic')}
        aria-label={tp.pinned ? translate('sidebar.unpinTopic', { title: tp.title }) : translate('sidebar.pinTopic2', { title: tp.title })}
        aria-pressed={Boolean(tp.pinned)}
        data-testid={`topic-pin-${tp.id}`}
        onClick={e => {
          e.stopPropagation()
          onPinTopic?.(tp, !tp.pinned)
        }}
      >
        {tp.pinned ? <Pin size={12} strokeWidth={2} fill="currentColor" /> : <Pin size={12} />}
      </button>
    )
    return (
      <div
        key={tp.id}
        role="button"
        tabIndex={0}
        className={`ic-nav-item ic-topic-row ${isActive ? 'active' : ''} ${running ? 'is-running' : ''} ${tp.pinned ? 'is-pinned' : ''} ${isConfirm ? 'is-confirm' : ''}`}
        title={`${tp.pinned ? translate('sidebar.pinned') : ''}${tp.title}\n${own.kind === 'project' ? translate('sidebar.project', { label: own.label }) : translate('board.noProject')} · ${statsTitle}`}
        data-testid={`topic-row-${tp.id}`}
        data-topic-owner={own.kind}
        data-topic-running={running ? 'true' : 'false'}
        data-topic-pinned={tp.pinned ? 'true' : 'false'}
        data-unassigned-tail={unassignedTail ? 'true' : undefined}
        aria-haspopup="menu"
        onClick={() => onSelectTopic(tp)}
        onContextMenu={e => openTopicContextMenu(tp, e)}
        onKeyDown={e => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onSelectTopic(tp)
          }
        }}
      >
        <span className="ic-topic-row-line">
          <span className="ic-nav-item-left">
            {/* Running = pulse dot; idle rows keep the empty 16px slot so titles stay on the project rows' x. */}
            <span className="ic-sb-icon" title={runTitle || undefined}>
              {running && <span className="ic-pulse-dot" aria-hidden="true" data-testid={`topic-running-${tp.id}`} />}
            </span>
            <span className="ic-nav-item-label">{tp.title}</span>
          </span>
          <span className="ic-topic-tail">
            <span className="ic-topic-acts" data-testid={`topic-acts-${tp.id}`}>
              {assigned && (
                <button
                  type="button"
                  className="ic-topic-assign-btn"
                  title={translate('sidebar.clickToReassign', { title: own.title })}
                  aria-label={translate('sidebar.belongsToClickToReassign', { title: tp.title, label: own.label })}
                  aria-haspopup="menu"
                  aria-expanded={assignMenu?.topicId === tp.id}
                  data-assign-anchor="true"
                  data-testid={`topic-assign-btn-${tp.id}`}
                  onClick={e => openAssignMenu(tp, e)}
                >
                  {translate('sidebar.assign')}
                </button>
              )}
              {tp.autopilot && (
                <span className="ic-topic-auto" role="img" aria-label={translate('sidebar.autopilotOn')} title={translate('sidebar.autopilotOn')} data-testid={`topic-auto-${tp.id}`}>
                  <Zap size={12} />
                </span>
              )}
              <button
                type="button"
                className={`ic-btn sm ic-topic-del ${isConfirm ? 'danger' : 'icon ghost'}`}
                title={isConfirm ? translate('quota.clickAgainToDelete') : translate('topic.delete')}
                aria-label={translate('sidebar.deleteTopic', { title: tp.title })}
                data-testid={`topic-delete-${tp.id}`}
                onClick={e => onDeleteTopic(e, tp.id)}
              >
                {isConfirm ? translate('sidebar.confirm') : <Trash2 size={12} />}
              </button>
              {!tp.pinned && pinButton}
            </span>
            {!assigned && (
              <button
                type="button"
                className="ic-topic-unassigned is-unassigned"
                title={own.title}
                aria-label={translate('sidebar.hasNoProjectClickToAssign', { title: tp.title })}
                aria-haspopup="menu"
                aria-expanded={assignMenu?.topicId === tp.id}
                data-assign-anchor="true"
                data-testid={`topic-unassigned-${tp.id}`}
                onClick={e => openAssignMenu(tp, e)}
              >
                {translate('sidebar.unassigned')}
              </button>
            )}
            {tp.waiting && <span className="ic-badge warn">{translate('sidebar.pending')}</span>}
            {tp.pinned && pinButton}
          </span>
        </span>
        {/* Screen readers still get ownership, run state and card stats (no longer drawn). */}
        <span className="ic-sr-only">
          {translate('sidebar.topicDetails', { first: assigned ? translate('sidebar.assignTo', { label: own.label }) : translate('board.noProject'), second: running ? translate('punctuation.suffix', { text: runTitle }) : '', statsTitle })}
        </span>
      </div>
    )
  }

  const assignTopic = assignMenu ? liveTopics.find(t => t.id === assignMenu.topicId) || null : null
  const ctxTopic = ctxMenu ? pageTopics.find(t => t.id === ctxMenu.topicId) || null : null
  const pickAssign = projectId => {
    const tp = assignTopic
    setAssignMenu(null)
    if (tp && String(tp.projectId || '') !== projectId) onAssignTopic?.(tp, projectId)
  }

  const firstTailIndex = topicRows.findIndex(r => r.unassignedTail)
  const tailCount = firstTailIndex >= 0 ? topicRows.length - firstTailIndex : 0

  const lists = (
    <div className="ic-sb-scroll" aria-hidden={isRail || undefined} inert={isRail || undefined}>
      <div className="ic-nav-section ic-sb-section ic-sb-section--projects">
        {isMobile ? (
          <button
            type="button"
            className="ic-sb-row ic-sb-project-toggle"
            aria-expanded={projectsOpen}
            aria-controls="sidebar-projects"
            onClick={() => setProjectsOpen(open => !open)}
          >
            <Folders size={16} strokeWidth={1.6} aria-hidden="true" />
            <span>{translate('sidebar.project2', { count: projects.length })}</span>
            <span className="ic-sb-label">{activeProjectLabel || translate('sidebar.noProjectSelected')}</span>
            <ChevronDown size={13} aria-hidden="true" />
          </button>
        ) : (
          <div className="ic-section-head">
            <span>{translate('sidebar.project2', { count: projects.length })}</span>
          </div>
        )}
        <div className="ic-sb-section-list" id="sidebar-projects" hidden={isMobile && !projectsOpen}>
          {projects.length === 0 ? (
            <button type="button" className="ic-nav-item ic-sb-empty-row" onClick={onAddProject}>
              <span className="ic-nav-item-left">
                <span className="ic-sb-icon"><Plus size={14} strokeWidth={1.7} /></span>
                <span className="ic-nav-item-label">{translate('project.addFirst')}</span>
              </span>
            </button>
          ) : (
            projects.map(renderProjectRow)
          )}
        </div>
      </div>

      <div className="ic-nav-section ic-sb-section ic-sb-section--topics">
        <div className="ic-section-head ic-topic-section-head">
          <span>{translate('sidebar.leadTopics')}</span>
          <span className="ic-topic-scope" role="group" aria-label={translate('sidebar.topicScope')} data-testid="topic-scope">
            <button
              type="button"
              className={`ic-topic-scope-btn ${effectiveScope === 'all' ? 'active' : ''}`}
              aria-pressed={effectiveScope === 'all'}
              title={translate('sidebar.showAllTopicsAcrossProjects', { liveTotal })}
              data-testid="topic-scope-all"
              onClick={() => onChangeTopicScope?.('all')}
            >
              {translate('common.all')} {liveTotal}
            </button>
            <button
              type="button"
              className={`ic-topic-scope-btn ${effectiveScope === 'project' ? 'active' : ''}`}
              aria-pressed={effectiveScope === 'project'}
              disabled={!activeProjectId}
              title={activeProjectId
                ? translate('sidebar.showTopicsFollowedByUnassignedTopics', { activeProjectLabel, projectScopeCount })
                : translate('sidebar.noProjectSelected')}
              data-testid="topic-scope-project"
              onClick={() => onChangeTopicScope?.('project')}
            >
              {translate('board.scope.project')} {projectScopeCount}
            </button>
            {/* #59 「显示已归档」: third segment of the scope chips (visible without scrolling); count in title / aria. */}
            <button
              type="button"
              className={`ic-topic-scope-btn ic-topic-archived-toggle ${showArchived ? 'active' : ''}`}
              aria-pressed={showArchived}
              aria-label={translate('sidebar.archivedTopics', { first: showArchived ? translate('sidebar.hide') : translate('sidebar.show'), archived: totals.archived })}
              onClick={onToggleShowArchived}
              data-testid="topic-show-archived"
              title={showArchived ? translate('sidebar.hideArchivedTopics', { archived: totals.archived }) : translate('sidebar.showArchivedTopicsRestorableAtThe', { archived: totals.archived })}
            >
              <Archive size={12} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </span>
        </div>
        <div className="ic-sb-section-list" data-testid="topic-list" data-topic-scope={effectiveScope}>
          {/* #59 archived group first when shown, so turning the switch on never means scrolling past 100 rows. */}
          {archivedRows.length > 0 && (
            <>
              <div className="ic-topic-group-sep is-archived" data-testid="topic-archived-sep">{translate('common.archived')} {totals.archived}</div>
              {archivedRows.map(tp => renderArchivedRow(tp))}
              <div className="ic-topic-group-sep" data-testid="topic-live-sep">{translate('sidebar.active')} {liveTotal}</div>
            </>
          )}
          {liveTopics.length === 0 ? (
            <div className="ic-sb-empty-hint">{translate('sidebar.noTopicsYetClickNewTo')}</div>
          ) : (
            <>
              {effectiveScope === 'project' && projectScopeCount === 0 && (
                <div className="ic-sb-empty-hint">{translate('punctuation.quote')}{activeProjectLabel}{translate('sidebar.hasNoTopics')}</div>
              )}
              {topicRows.map((row, i) => (
                <React.Fragment key={row.topic.id}>
                  {i === firstTailIndex && (
                    <div className="ic-topic-group-sep" data-testid="topic-unassigned-sep">{translate('sidebar.unassigned')} {tailCount}</div>
                  )}
                  {renderTopicRow(row)}
                </React.Fragment>
              ))}
            </>
          )}
          {totals.hasMore && (
            <button
              type="button"
              className="ic-nav-item ic-topic-more"
              onClick={onLoadMoreTopics}
              data-testid="topic-load-more"
              title={translate('sidebar.loadMoreByLatestActivityOf', { count: liveTopics.length, liveTotal })}
            >
              <span className="ic-nav-item-left">
                <span className="ic-sb-icon" />
                <span className="ic-nav-item-label">{translate('sidebar.loadMore', { count: liveTopics.length, liveTotal })}</span>
              </span>
            </button>
          )}
        </div>
      </div>
    </div>
  )

  const railMid = (
    <div className="ic-sb-railmid" aria-hidden={!isRail || undefined}>
      <button
        type="button"
        className={`ic-sb-row ${railMenu?.kind === 'projects' ? 'active' : ''}`}
        data-rail-menu="projects"
        {...tipAttr(translate('sidebar.project2', { count: projects.length }))}
        aria-label={translate('settings.projects', { count: projects.length })}
        aria-expanded={railMenu?.kind === 'projects'}
        tabIndex={isRail ? 0 : -1}
        onClick={e => openRailMenu('projects', e)}
      >
        <Folders size={16} strokeWidth={1.6} />
      </button>
      <button
        type="button"
        className={`ic-sb-row ${railMenu?.kind === 'topics' ? 'active' : ''}`}
        data-rail-menu="topics"
        {...tipAttr(waitingTopics > 0 ? translate('sidebar.leadTopicPending', { liveTotal, waitingTopics }) : translate('sidebar.leadTopic', { liveTotal }))}
        aria-label={translate('sidebar.leadTopics2', { liveTotal })}
        aria-expanded={railMenu?.kind === 'topics'}
        tabIndex={isRail ? 0 : -1}
        onClick={e => openRailMenu('topics', e)}
      >
        <MessagesSquare size={16} strokeWidth={1.6} />
        {(waitingTopics > 0 || runningTopics > 0) && (
          <span className={`ic-sb-rail-dot ${waitingTopics > 0 ? 'warn' : ''}`} aria-hidden="true" />
        )}
      </button>
    </div>
  )

  const navRow = item => {
    const Icon = item.icon
    const isActive = view === item.id
    return (
      <button
        key={item.id}
        type="button"
        className={`ic-sb-row ic-rail-btn ${isActive ? 'active' : ''}`}
        onClick={() => onNavigate(item.id)}
        aria-label={item.label}
        aria-current={isActive ? 'page' : undefined}
        title={isRail ? undefined : item.label}
        {...tipAttr(item.label)}
      >
        <Icon size={16} strokeWidth={1.6} />
        <span className="ic-sb-label">{isMobile ? item.shortLabel || item.label : item.label}</span>
      </button>
    )
  }

  return (
    <aside
      ref={asideRef}
      className={`ic-sidebar ${isRail ? 'is-rail' : ''} ${mobileOpen ? 'open' : ''}`}
      aria-label={translate('sidebar.sidebarNavigation')}
      data-rail={isRail ? 'true' : 'false'}
      onMouseOver={onPointerOver}
      onMouseLeave={hideTip}
      onFocus={onFocusIn}
      onBlur={hideTip}
      onClickCapture={hideTip}
    >
      <div className="ic-sb-head">
        {isMobile ? (
          <>
            <span className="ic-sb-head-title">{translate('sidebar.workspace')}</span>
            <button type="button" className="ic-btn icon sm ghost" onClick={onCloseMobile} aria-label={translate('sidebar.closeSidebar')}>
              <X size={15} />
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="ic-sb-row ic-sb-toggle"
              onClick={onToggleRail}
              aria-label={isRail ? translate('sidebar.expandSidebar') : translate('sidebar.collapseSidebar')}
              aria-expanded={!isRail}
              title={isRail ? undefined : translate('sidebar.collapseSidebarB')}
              {...tipAttr(translate('sidebar.expandSidebarB'))}
            >
              {isRail ? <PanelLeftOpen size={16} strokeWidth={1.6} /> : <PanelLeftClose size={16} strokeWidth={1.6} />}
            </button>
            <span className="ic-sb-head-title ic-sb-label">{translate('sidebar.workspace')}</span>
          </>
        )}
      </div>

      <div className="ic-sb-top">
        <button
          ref={newBtnRef}
          type="button"
          className={`ic-sb-row ic-sb-row--primary ${newMenu ? 'is-open' : ''}`}
          onClick={toggleNewMenu}
          aria-label={translate('sidebar.new')}
          aria-haspopup="menu"
          aria-expanded={Boolean(newMenu)}
          title={isRail ? undefined : translate('sidebar.createATopicCardProjectAgent')}
          data-testid="sidebar-new-btn"
          {...tipAttr(translate('sidebar.new2'))}
        >
          <Plus size={16} strokeWidth={1.8} />
          <span className="ic-sb-label">{translate('sidebar.new')}</span>
          {!isRail && <ChevronDown size={13} className="ic-sb-new-caret" aria-hidden="true" />}
        </button>
      </div>

      <div className="ic-sb-mid">
        {lists}
        {!isMobile && railMid}
      </div>

      <nav className="ic-sb-foot" aria-label={translate('sidebar.mainNavigation')}>
        {navItems.map(navRow)}
        <div className="ic-sb-foot-divider" />
        {updateLabel && (
          <a className="ic-sb-row ic-sb-update" href={update.releaseUrl} target="_blank" rel="noopener noreferrer"
            aria-label={updateLabel} {...tipAttr(updateLabel)} data-testid="sidebar-update">
            <ExternalLink size={16} strokeWidth={1.6} aria-hidden="true" />
            <span className="ic-sb-label">{updateLabel}</span>
          </a>
        )}
        {navRow(settingsItem)}
      </nav>

      {newMenu && createPortal(
        <div
          ref={newMenuRef}
          className="ic-new-menu"
          role="menu"
          aria-label={translate('sidebar.createMenu')}
          data-testid="sidebar-new-menu"
          style={{ left: newMenu.left, top: newMenu.top, width: newMenu.width }}
        >
          <button type="button" role="menuitem" className="ic-new-menu-item" onClick={runNewAction(onCreateTopic)} data-testid="new-menu-topic">
            <MessageSquarePlus size={14} />
            <span>{translate('sidebar.newTopic')}</span>
          </button>
          <button type="button" role="menuitem" className="ic-new-menu-item" onClick={runNewAction(onOpenCreateTodo)} data-testid="new-menu-todo">
            <KanbanSquare size={14} />
            <span>{translate('board.newCard')}</span>
          </button>
          <button type="button" role="menuitem" className="ic-new-menu-item" onClick={runNewAction(onAddProject)} data-testid="new-menu-project">
            <FolderPlus size={14} />
            <span>{translate('project.create')}</span>
          </button>
          <div className="ic-new-menu-sep" aria-hidden="true" />
          <button type="button" role="menuitem" className="ic-new-menu-item" onClick={runNewAction(onCreateAgent)} data-testid="new-menu-agent">
            <Bot size={14} />
            <span>{translate('agents.newAgent')}</span>
          </button>
          <button type="button" role="menuitem" className="ic-new-menu-item" onClick={runNewAction(onCreateSchedule)} data-testid="new-menu-schedule">
            <CalendarClock size={14} />
            <span>{translate('sidebar.newSchedule')}</span>
          </button>
        </div>,
        document.body,
      )}

      {tip && createPortal(
        <div className="ic-rail-tip" role="tooltip" style={{ left: tip.left, top: tip.top }}>
          {tip.label}
        </div>,
        document.body,
      )}

      {railMenu && createPortal(
        <div
          ref={menuRef}
          className="ic-rail-pop"
          role="dialog"
          aria-label={railMenu.kind === 'projects' ? translate('sidebar.projectList') : translate('sidebar.leadTopicList')}
          style={{ left: railMenu.left, top: railMenu.top, maxHeight: `min(420px, calc(100vh - ${railMenu.top + 12}px))` }}
        >
          <div className="ic-rail-pop-head">
            <span>{railMenu.kind === 'projects' ? translate('sidebar.project2', { count: projects.length }) : translate('sidebar.leadTopics3', { count: topicRows.length, second: effectiveScope === 'project' ? translate('sidebar.thisProject') : '' })}</span>
          </div>
          <div className="ic-rail-pop-list">
            {railMenu.kind === 'projects' ? (
              projects.length === 0 ? (
                <button type="button" className="ic-nav-item" onClick={closeAfter(onAddProject)}>
                  <span className="ic-nav-item-left">
                    <Plus size={14} />
                    <span className="ic-nav-item-label">{translate('project.addFirst')}</span>
                  </span>
                </button>
              ) : projects.map(p => (
                <button
                  key={p.id}
                  type="button"
                  className={`ic-nav-item ${activeProjectId === p.id ? 'active' : ''}`}
                  onClick={closeAfter(() => onSelectProject(p.id))}
                >
                  <span className="ic-nav-item-left">
                    <ProjectAvatar project={p} size="sm" />
                    <span className="ic-nav-item-label">{p.displayName || p.name}</span>
                  </span>
                </button>
              ))
            ) : (
              topicRows.length === 0 ? (
                <div className="ic-sb-empty-hint">{translate('sidebar.noTopics')}</div>
              ) : topicRows.map(({ topic: tp }) => {
                const running = isTopicRunning(tp, statsByTopic.get(tp.id))
                const own = topicOwnership(tp, projects)
                return (
                  <button
                    key={tp.id}
                    type="button"
                    className={`ic-nav-item ${activeTopicId === tp.id && view === 'workbench' ? 'active' : ''}`}
                    title={`${tp.title} · ${own.kind === 'project' ? own.label : translate('sidebar.unassigned')}`}
                    onClick={closeAfter(() => onSelectTopic(tp))}
                  >
                    <span className="ic-nav-item-left">
                      {running ? <span className="ic-pulse-dot" /> : <MessageSquare size={14} strokeWidth={1.6} />}
                      <span className="ic-nav-item-label">{tp.title}</span>
                    </span>
                    {tp.pinned && <Pin size={11} strokeWidth={2} fill="currentColor" className="ic-topic-pin-mark" aria-label={translate('sidebar.pinned2')} />}
                    {tp.waiting && <span className="ic-badge warn">{translate('sidebar.pending')}</span>}
                    {!tp.waiting && running && <span className="ic-topic-run">{translate('common.running')}</span>}
                    {!tp.waiting && !running && own.kind !== 'project' && <span className="ic-topic-owner is-unassigned is-static">{translate('sidebar.unassigned')}</span>}
                  </button>
                )
              })
            )}
          </div>
        </div>,
        document.body,
      )}
      {ctxMenu && ctxTopic && createPortal(
        <div
          ref={ctxRef}
          className="ic-rail-pop ic-topic-ctx-pop"
          role="menu"
          aria-label={translate('sidebar.actionsFor', { title: ctxTopic.title })}
          data-testid="topic-ctx-menu"
          style={{ left: ctxMenu.left, top: ctxMenu.top, width: ctxMenu.width }}
          onContextMenu={e => e.preventDefault()}
        >
          <button
            type="button"
            role="menuitem"
            className="ic-nav-item"
            data-testid="topic-ctx-pin"
            onClick={() => {
              setCtxMenu(null)
              onPinTopic?.(ctxTopic, !ctxTopic.pinned)
            }}
          >
            <span className="ic-nav-item-left">
              <Pin size={13} />
              <span className="ic-nav-item-label">{ctxTopic.pinned ? translate('sidebar.unpin') : translate('sidebar.pinTopic')}</span>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ic-nav-item"
            data-testid="topic-ctx-assign"
            onClick={() => {
              const at = { left: ctxMenu.left, top: ctxMenu.top, bottom: ctxMenu.top }
              setCtxMenu(null)
              openAssignAt(ctxTopic, at)
            }}
          >
            <span className="ic-nav-item-left">
              <Folders size={13} />
              <span className="ic-nav-item-label">{translate('sidebar.assign2')}</span>
            </span>
            <span className="ic-topic-ctx-hint">{topicOwnership(ctxTopic, projects).label}</span>
          </button>
          {/* Autopilot is a state marker here, not a switch (the sidebar has no toggle callback). */}
          <div
            role="menuitem"
            aria-disabled="true"
            className="ic-nav-item ic-topic-ctx-state"
            data-testid="topic-ctx-autopilot"
          >
            <span className="ic-nav-item-left">
              <Zap size={13} />
              <span className="ic-nav-item-label">{translate('sidebar.autopilot', { value: ctxTopic.autopilot ? translate('sidebar.on') : translate('sidebar.off') })}</span>
            </span>
          </div>
          <button
            type="button"
            role="menuitem"
            className="ic-nav-item"
            data-testid="topic-ctx-archive"
            onClick={() => {
              setCtxMenu(null)
              onArchiveTopic?.(ctxTopic, !ctxTopic.archived)
            }}
          >
            <span className="ic-nav-item-left">
              {ctxTopic.archived ? <RotateCcw size={13} /> : <Archive size={13} />}
              <span className="ic-nav-item-label">{ctxTopic.archived ? translate('sidebar.restoreTopic2') : translate('sidebar.archiveTopic')}</span>
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ic-nav-item ic-topic-ctx-danger"
            data-testid="topic-ctx-delete"
            onClick={e => {
              setCtxMenu(null)
              onDeleteTopic(e, ctxTopic.id)
            }}
          >
            <span className="ic-nav-item-left">
              <Trash2 size={13} />
              <span className="ic-nav-item-label">{translate('topic.delete')}</span>
            </span>
          </button>
        </div>,
        document.body,
      )}
      {assignMenu && assignTopic && createPortal(
        <div
          ref={assignRef}
          className="ic-rail-pop ic-topic-assign-pop"
          role="menu"
          aria-label={translate('sidebar.assignToAProject', { title: assignTopic.title })}
          data-testid="topic-assign-pop"
          style={{ left: assignMenu.left, top: assignMenu.top, width: assignMenu.width }}
        >
          <div className="ic-rail-pop-head">
            <span>{translate('sidebar.assignToProject')}</span>
          </div>
          <div className="ic-rail-pop-list">
            {projects.length === 0 ? (
              <div className="ic-sb-empty-hint">{translate('sidebar.noProjectsYet')}</div>
            ) : projects.map(p => {
              const cur = String(assignTopic.projectId || '') === p.id
              return (
                <button
                  key={p.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={cur}
                  className={`ic-nav-item ${cur ? 'active' : ''}`}
                  data-testid={`topic-assign-${p.id}`}
                  onClick={() => pickAssign(p.id)}
                >
                  <span className="ic-nav-item-left">
                    <ProjectAvatar project={p} size="sm" />
                    <span className="ic-nav-item-label">{p.displayName || p.name}</span>
                  </span>
                  {cur && <Check size={13} aria-label={translate('sidebar.currentProject')} />}
                </button>
              )
            })}
            {String(assignTopic.projectId || '') && (
              <button
                type="button"
                role="menuitem"
                className="ic-nav-item ic-topic-assign-clear"
                data-testid="topic-assign-clear"
                onClick={() => pickAssign('')}
              >
                <span className="ic-nav-item-left">
                  <X size={13} />
                  <span className="ic-nav-item-label">{translate('sidebar.removeAssignment')}</span>
                </span>
              </button>
            )}
          </div>
        </div>,
        document.body,
      )}
    </aside>
  )
}
