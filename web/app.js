/**
 * PorterAI Harness · Web UI
 *
 * 分层：SSE 只负责"有新事件/新 token/审批请求"，渲染数据永远来自 `/api/sessions/:id` 投影。
 * 这样投影逻辑只有服务端一份，客户端不会与 CLI 漂移。
 *
 * 安全：所有模型文本走 textContent / 自建 DOM（markdown.js 不用 innerHTML）。
 */

import { renderMarkdown } from './markdown.js'

function renderMarkdownWithFiles(text) {
  return renderMarkdown(text, { onFileReference: (reference) => void openFileReference(reference) })
}

async function openFileReference(reference) {
  const dialog = el('file-dialog')
  if (dialog === undefined || dialog === null) return
  const title = el('file-dialog-title')
  const meta = el('file-dialog-meta')
  const content = el('file-dialog-content')
  const lineText = reference.line === undefined
    ? ''
    : reference.endLine !== undefined && reference.endLine !== reference.line
      ? ` · 第 ${reference.line}-${reference.endLine} 行`
      : ` · 第 ${reference.line} 行`
  title.textContent = reference.path
  meta.textContent = `加载中…${lineText}`
  content.replaceChildren()
  dialog.showModal()
  try {
    const file = await api(`/api/file?path=${encodeURIComponent(reference.path)}`)
    const lines = String(file.content ?? '').split('\n')
    const pre = document.createElement('pre')
    pre.className = 'file-preview'
    let target
    lines.forEach((line, index) => {
      const row = document.createElement('div')
      row.className = 'file-preview-line'
      const number = reference.line !== undefined && index + 1 >= reference.line &&
        index + 1 <= (reference.endLine ?? reference.line)
      if (number) {
        row.classList.add('target')
        target = row
      }
      const lineNumber = document.createElement('span')
      lineNumber.className = 'file-preview-number'
      lineNumber.textContent = String(index + 1)
      const text = document.createElement('span')
      text.className = 'file-preview-text'
      text.textContent = line === '' ? ' ' : line
      row.append(lineNumber, text)
      pre.appendChild(row)
    })
    content.appendChild(pre)
    meta.textContent = `${lines.length} 行${lineText}${file.truncated ? ' · 文件过大，已截断' : ''}${file.path !== undefined ? ` · ${file.path}` : ''}`
    if (target !== undefined) {
      setTimeout(() => target.scrollIntoView({ block: 'center' }), 0)
    }
  } catch (error) {
    const message = document.createElement('p')
    message.className = 'muted'
    message.textContent = `无法打开文件：${error instanceof Error ? error.message : String(error)}`
    content.replaceChildren(message)
    meta.textContent = reference.path
  }
}

const state = {
  token: '',
  sessionId: '',
  view: null,
  sessions: [],
  running: false,
  stream: null,
  liveEl: null,
  liveText: '',
  liveReasoning: '',
  approvals: [],
  currentApproval: null,
  knownApprovals: new Set(),
  questions: [],
  currentQuestion: null,
  knownQuestions: new Set(),
  refreshTimer: null,
  pinned: true,
  config: null,
  themeMode: 'dark',
  tab: 'chat',
  trajectory: null,
  trajectoryLoading: false,
  trajectoryDirty: false,
  trajectoryRequest: 0,
  promptDialog: null,
  attachments: [],
  renameSessionId: null,
  questionNavOpen: false,
}

const THEME_KEY = 'porterai.theme'
const THEMES = [
  { id: 'dark', label: '墨夜', icon: '☾', mode: 'dark', desc: '中性深色 · 蓝色强调', bg: '#0d1117', accent: '#6ea8fe', color: '#0d1117' },
  { id: 'light', label: '纸白', icon: '☀', mode: 'light', desc: '清爽浅色 · 蓝色强调', bg: '#f6f8fa', accent: '#2563eb', color: '#f6f8fa' },
  { id: 'forest', label: '深林', icon: '❖', mode: 'dark', desc: '墨绿深色 · 翡翠强调', bg: '#0c1210', accent: '#5fd4a0', color: '#0c1210' },
  { id: 'sand', label: '暖砂', icon: '◐', mode: 'light', desc: '暖白纸感 · 陶土强调', bg: '#f7f3ec', accent: '#b4532a', color: '#f7f3ec' },
]
const THEME_ORDER = THEMES.map((theme) => theme.id)
const THEME_META = Object.fromEntries(THEMES.map((theme) => [theme.id, theme]))

const el = (id) => document.getElementById(id)
const transcript = el('transcript')
const itemsEl = el('items')
const input = el('input')
const sendBtn = el('send')
const stopBtn = el('stop')
const attachmentsEl = el('composer-attachments')
const liveEl = el('live')
const liveTextEl = el('live-text')
const liveReasoningEl = el('live-reasoning')
const liveReasoningTextEl = el('live-reasoning-text')
const trajectoryView = el('trajectory-view')
const trajectoryItemsEl = el('trajectory-items')
const TRAJECTORY_PAGE_SIZE = 50
const TRAJECTORY_LOAD_TOP_PX = 80
const MAX_ATTACHMENTS = 4
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const CHANGES_PREVIEW_LIMIT = 3
const PRESENCE_CLIENT_ID = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
  ? crypto.randomUUID()
  : `client-${Date.now()}-${Math.random().toString(36).slice(2)}`

/* ───────────────────────────── 启动 ───────────────────────────── */

boot()

async function boot() {
  captureToken()
  startPresenceHeartbeat()
  startTimingTicker()
  initTheme()
  bindEvents()
  await Promise.all([loadConfig(), loadSessions()])
  const params = new URL(window.location.href).searchParams
  if (params.get('tab') === 'trajectory') state.tab = 'trajectory'
  const linked = params.get('session')
  const last = localStorage.getItem('porterai.lastSession')
  const target =
    (linked !== null ? state.sessions.find((session) => session.id === linked) ?? { id: linked } : undefined) ??
    state.sessions.find((session) => session.id === last) ??
    state.sessions[0]
  if (target !== undefined) {
    await openSession(target.id)
  } else {
    renderEmpty()
  }
  applyTabVisibility()
  if (state.tab === 'trajectory') {
    renderTrajectory()
    scrollTrajectoryToBottom()
  }
  autoResize()
}

function captureToken() {
  const url = new URL(window.location.href)
  const token = url.searchParams.get('token') ?? sessionStorage.getItem('porterai.token') ?? ''
  state.token = token
  if (token !== '') sessionStorage.setItem('porterai.token', token)
  if (url.searchParams.has('token')) {
    url.searchParams.delete('token')
    window.history.replaceState({}, '', url.pathname + url.search + url.hash)
  }
}

function withToken(path) {
  if (state.token === '') return path
  return `${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(state.token)}`
}

async function api(path, options = {}) {
  const response = await fetch(withToken(path), {
    headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
    ...options,
  })
  if (response.status === 401) {
    showBanner('需要访问令牌。请用 `porterai serve` 打印的带 token 的地址打开页面。')
    throw new Error('unauthorized')
  }
  if (!response.ok) {
    const body = await response.text()
    let message = body
    try {
      message = JSON.parse(body).error ?? body
    } catch {
      // 保留原始文本
    }
    throw new Error(`${response.status} ${message}`)
  }
  if (response.status === 204) return null
  return await response.json()
}

/* ───────────────────────────── 事件绑定 ───────────────────────────── */

function bindEvents() {
  el('new-session').addEventListener('click', () => void createSession())
  el('send').addEventListener('click', () => void send())
  el('stop').addEventListener('click', () => void cancel())
  el('refresh-sessions').addEventListener('click', () => void loadSessions())
  el('caps-btn').addEventListener('click', () => void showCapabilities())
  el('caps-close').addEventListener('click', () => el('caps-dialog').close())
  el('theme-toggle').addEventListener('click', (event) => {
    event.stopPropagation()
    const menu = el('theme-menu')
    toggleThemeMenu(menu.classList.contains('hidden'))
  })
  el('theme-menu').addEventListener('click', (event) => event.stopPropagation())
  document.addEventListener('click', () => {
    const menu = el('theme-menu')
    if (menu !== null && !menu.classList.contains('hidden')) toggleThemeMenu(false)
  })
  el('settings-btn').addEventListener('click', () => void showSettings())
  el('settings-close').addEventListener('click', () => el('settings-dialog').close())
  el('settings-save').addEventListener('click', () => void saveSettings())
  el('approval-allow').addEventListener('click', () => void resolveApproval(true))
  el('approval-deny').addEventListener('click', () => void resolveApproval(false))
  el('approval-dialog').addEventListener('cancel', (event) => {
    // Esc 不允许静默关闭：要么批准、要么拒绝，决定必须写进日志。
    event.preventDefault()
  })
  el('question-submit').addEventListener('click', () => void submitQuestion(false))
  el('question-skip').addEventListener('click', () => void submitQuestion(true))
  el('question-form').addEventListener('submit', (event) => {
    // 单问题弹窗在输入框按 Enter 会触发隐式提交；必须拦截，否则 method="dialog" 会静默关闭弹窗。
    event.preventDefault()
    void submitQuestion(false)
  })
  el('question-dialog').addEventListener('cancel', (event) => {
    // Esc 不静默关掉：要么提交回答、要么显式跳过；决定必须写进日志。
    event.preventDefault()
  })
  el('toggle-sidebar').addEventListener('click', () => el('sidebar').classList.toggle('open'))
  el('tab-chat').addEventListener('click', () => void setTab('chat'))
  el('tab-trajectory').addEventListener('click', () => void setTab('trajectory'))
  el('prompt-close').addEventListener('click', () => el('prompt-dialog').close())
  el('prompt-copy').addEventListener('click', () => void copyPromptDialog())
  el('request-close').addEventListener('click', () => el('request-dialog').close())
  el('request-copy').addEventListener('click', () => void copyRequestDialog())
  el('file-dialog-close').addEventListener('click', () => el('file-dialog').close())
  el('image-dialog-close').addEventListener('click', () => el('image-dialog').close())
  el('rename-close').addEventListener('click', () => el('rename-dialog').close())
  el('rename-save').addEventListener('click', () => void saveRename())
  el('rename-form').addEventListener('submit', (event) => {
    event.preventDefault()
    void saveRename()
  })
  el('rename-dialog').addEventListener('close', () => {
    state.renameSessionId = null
  })
  el('question-nav-toggle').addEventListener('click', () => {
    state.questionNavOpen = !state.questionNavOpen
    syncQuestionNavVisibility()
    if (state.questionNavOpen) updateQuestionNavActive()
  })
  document.addEventListener('click', (event) => {
    if (!state.questionNavOpen) return
    const nav = el('question-nav')
    const toggle = el('question-nav-toggle')
    if (event.target instanceof Node && (nav.contains(event.target) || toggle.contains(event.target))) return
    state.questionNavOpen = false
    syncQuestionNavVisibility()
  })
  el('changes-close').addEventListener('click', () => el('changes-dialog').close())
  for (const dialog of document.querySelectorAll('dialog:not(#approval-dialog):not(#question-dialog)')) {
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close()
    })
  }

  input.addEventListener('input', () => {
    autoResize()
    updateSendState()
  })
  input.addEventListener('paste', handlePaste)
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void send()
    }
  })

  transcript.addEventListener('scroll', () => {
    state.pinned = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 120
    updateQuestionNavActive()
  })
  trajectoryView.addEventListener('scroll', () => {
    if (state.tab !== 'trajectory') return
    const trajectory = state.trajectory
    if (trajectory === null || !trajectory.hasMore) return
    if (trajectory.loadingOlder || state.trajectoryLoading) return
    if (trajectoryView.scrollTop > TRAJECTORY_LOAD_TOP_PX) return
    void loadEarlierTrajectory()
  })

  document.querySelectorAll('[data-prompt]').forEach((button) => {
    button.addEventListener('click', () => {
      input.value = button.dataset.prompt ?? ''
      autoResize()
      input.focus()
    })
  })

  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'k') {
      event.preventDefault()
      void createSession()
    }
    if (event.key === 'Escape' && state.running) {
      // 不自动取消：误触 Esc 会毁掉正在跑的任务；明确用停止按钮。
    }
    if (event.key === 'Escape') {
      const menu = el('theme-menu')
      if (menu !== null && !menu.classList.contains('hidden')) toggleThemeMenu(false)
    }
  })

  window.addEventListener('resize', autoResize)
}

function autoResize() {
  input.style.height = 'auto'
  input.style.height = `${Math.min(220, input.scrollHeight)}px`
}

/* ───────────────────────────── 数据加载 ───────────────────────────── */

async function loadConfig() {
  try {
    state.config = await api('/api/config')
    el('model-chip').textContent = `${state.config.provider}:${state.config.model}`
    el('sandbox-chip').textContent = state.config.sandbox
    el('workspace').textContent = state.config.workspace
    el('workspace').title = state.config.workspace
    el('version').textContent = `PorterAI Harness v${state.config.version}`
  } catch (error) {
    toast(`读取配置失败：${error.message}`, 'error')
  }
}

async function loadSessions() {
  try {
    const data = await api('/api/sessions')
    state.sessions = data.sessions ?? []
    renderSessions()
  } catch (error) {
    toast(`读取会话失败：${error.message}`, 'error')
  }
}

async function createSession() {
  try {
    const data = await api('/api/sessions', { method: 'POST', body: '{}' })
    await loadSessions()
    await openSession(data.id)
    input.focus()
    return data.id
  } catch (error) {
    toast(`新建会话失败：${error.message}`, 'error')
    return null
  }
}

async function openSession(id) {
  state.sessionId = id
  state.trajectory = null
  state.trajectoryLoading = false
  state.trajectoryDirty = false
  state.trajectoryRequest += 1
  state.promptDialog = null
  localStorage.setItem('porterai.lastSession', id)
  el('sidebar').classList.remove('open')
  clearLive()
  await refresh({ forceScroll: true })
  connectStream(id)
  renderSessions()
  void loadPendingApprovals()
  void loadPendingQuestions()
  input.focus()
}

/** 页面晚打开/刷新后，仍能看到等待中的审批（服务端保留 pending 列表）。 */
async function loadPendingApprovals() {
  try {
    const data = await api('/api/approvals')
    for (const request of data.approvals ?? []) {
      enqueueApproval(request)
    }
  } catch {
    // 审批列表不是关键路径，失败时静默（SSE 仍会推送新请求）。
  }
}

/** 页面晚打开/刷新后，仍能看到等待回答的问题（服务端保留 pending 列表）。 */
async function loadPendingQuestions() {
  try {
    const data = await api('/api/questions')
    for (const request of data.questions ?? []) {
      enqueueQuestion(request)
    }
  } catch {
    // 问题列表不是关键路径，失败时静默（SSE 仍会推送新请求）。
  }
}

async function refresh({ forceScroll = false } = {}) {
  if (state.sessionId === '') return
  try {
    const view = await api(`/api/sessions/${state.sessionId}`)
    const shouldStick = forceScroll || state.pinned
    state.view = view
    state.running = view.status.state === 'running'
    render(view)
    if (state.tab === 'trajectory') {
      await loadTrajectory()
    } else if (shouldStick) {
      scrollToBottom()
    }
  } catch (error) {
    showBanner(`会话加载失败：${error.message}`)
  }
}

function scheduleRefresh() {
  if (state.refreshTimer !== null) return
  state.refreshTimer = window.setTimeout(() => {
    state.refreshTimer = null
    void refresh()
    void loadSessions()
  }, 120)
}

/* ───────────────────────────── 视图切换与轨迹 ───────────────────────────── */

async function setTab(tab) {
  if (tab !== 'chat' && tab !== 'trajectory') return
  state.tab = tab
  applyTabVisibility()
  const url = new URL(window.location.href)
  if (tab === 'trajectory') url.searchParams.set('tab', 'trajectory')
  else url.searchParams.delete('tab')
  window.history.replaceState({}, '', url.pathname + url.search + url.hash)
  if (tab === 'trajectory') {
    await loadTrajectory()
  } else {
    scrollToBottom()
  }
}

function applyTabVisibility() {
  const chat = state.tab === 'chat'
  el('transcript').classList.toggle('hidden', !chat)
  trajectoryView.classList.toggle('hidden', chat)
  syncQuestionNavVisibility()
  el('tab-chat').classList.toggle('active', chat)
  el('tab-trajectory').classList.toggle('active', !chat)
  el('tab-chat').setAttribute('aria-selected', String(chat))
  el('tab-trajectory').setAttribute('aria-selected', String(!chat))
}

async function loadTrajectory() {
  if (state.sessionId === '') {
    state.trajectory = { items: [], hasMore: false, loadingOlder: false }
    if (state.tab === 'trajectory') renderTrajectory()
    return
  }
  if (state.trajectory === null) {
    if (state.trajectoryLoading) return
    await loadInitialTrajectory()
    return
  }
  await refreshTrajectory()
}

async function loadInitialTrajectory() {
  const sessionId = state.sessionId
  const request = ++state.trajectoryRequest
  state.trajectoryLoading = true
  try {
    const data = await api(
      `/api/sessions/${encodeURIComponent(sessionId)}/trajectory?limit=${TRAJECTORY_PAGE_SIZE}`,
    )
    if (state.sessionId !== sessionId || request !== state.trajectoryRequest) return
    state.trajectory = {
      items: sortTrajectoryItems(data.items ?? []),
      hasMore: data.hasMore === true,
      loadingOlder: false,
    }
    state.trajectoryDirty = false
    if (state.tab === 'trajectory') {
      renderTrajectory()
      scrollTrajectoryToBottom()
    }
  } catch (error) {
    if (state.sessionId === sessionId && request === state.trajectoryRequest) {
      showBanner(`轨迹加载失败：${error.message}`)
    }
  } finally {
    if (request === state.trajectoryRequest) state.trajectoryLoading = false
  }
}

async function refreshTrajectory() {
  const current = state.trajectory
  if (current === null || state.sessionId === '') return
  if (state.trajectoryLoading || current.loadingOlder) {
    state.trajectoryDirty = true
    return
  }
  const sessionId = state.sessionId
  const request = ++state.trajectoryRequest
  const oldest = current.items[0]?.seq
  const query = oldest === undefined ? `limit=${TRAJECTORY_PAGE_SIZE}` : `from=${oldest}`
  state.trajectoryLoading = true
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}/trajectory?${query}`)
    if (state.sessionId !== sessionId || state.trajectory !== current || request !== state.trajectoryRequest) {
      return
    }
    const pinned = trajectoryPinned()
    current.items = sortTrajectoryItems(data.items ?? [])
    current.hasMore = data.hasMore === true
    state.trajectoryDirty = false
    if (state.tab === 'trajectory') {
      renderTrajectory({ keepScroll: true })
      if (pinned) scrollTrajectoryToBottom()
    }
  } catch (error) {
    if (state.sessionId === sessionId && request === state.trajectoryRequest) {
      showBanner(`轨迹加载失败：${error.message}`)
    }
  } finally {
    if (request === state.trajectoryRequest) {
      state.trajectoryLoading = false
      if (state.trajectoryDirty) {
        state.trajectoryDirty = false
        void refreshTrajectory()
      }
    }
  }
}

async function loadEarlierTrajectory() {
  const current = state.trajectory
  if (current === null || state.sessionId === '') return false
  if (!current.hasMore || current.loadingOlder || state.trajectoryLoading) return false
  const oldest = current.items[0]?.seq
  if (oldest === undefined) return false
  const sessionId = state.sessionId
  current.loadingOlder = true
  if (state.tab === 'trajectory') renderTrajectory({ keepScroll: true })
  try {
    const data = await api(
      `/api/sessions/${encodeURIComponent(sessionId)}/trajectory?before=${oldest}&limit=${TRAJECTORY_PAGE_SIZE}`,
    )
    if (state.sessionId !== sessionId || state.trajectory !== current) return false
    const anchor = {
      scrollTop: trajectoryView.scrollTop,
      scrollHeight: trajectoryView.scrollHeight,
    }
    current.items = mergeTrajectoryItems(data.items ?? [], current.items)
    current.hasMore = data.hasMore === true
    current.loadingOlder = false
    if (state.tab === 'trajectory') renderTrajectory({ prepend: anchor })
    return true
  } catch (error) {
    if (state.sessionId === sessionId) showBanner(`更早的轨迹加载失败：${error.message}`)
    return false
  } finally {
    if (state.sessionId === sessionId && state.trajectory === current) {
      if (current.loadingOlder) {
        current.loadingOlder = false
        if (state.tab === 'trajectory') renderTrajectory({ keepScroll: true })
      }
      if (state.trajectoryDirty) {
        state.trajectoryDirty = false
        void refreshTrajectory()
      }
    }
  }
}

/** 打开历史提示词差异前，按需向前加载包含目标 seq 的页面。 */
async function ensureTrajectoryItem(seq) {
  let guard = 0
  while (
    state.trajectory !== null
    && findTrajectoryItem(seq) === undefined
    && state.trajectory.hasMore
    && guard < 100
  ) {
    if (!(await loadEarlierTrajectory())) break
    guard += 1
  }
  return findTrajectoryItem(seq)
}

function findTrajectoryItem(seq) {
  return state.trajectory?.items.find((item) => item.seq === seq)
}

function sortTrajectoryItems(items) {
  return [...items].sort((a, b) => a.seq - b.seq)
}

function mergeTrajectoryItems(items, existing) {
  const bySeq = new Map()
  for (const item of existing) bySeq.set(item.seq, item)
  for (const item of items) bySeq.set(item.seq, item)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

function trajectoryPinned() {
  return trajectoryView.scrollHeight - trajectoryView.scrollTop - trajectoryView.clientHeight < 120
}

function scrollTrajectoryToBottom() {
  trajectoryView.scrollTop = trajectoryView.scrollHeight
}

function renderTrajectory({ keepScroll = false, prepend = null } = {}) {
  const previousTop = trajectoryView.scrollTop
  trajectoryItemsEl.replaceChildren()
  const items = state.trajectory?.items ?? []
  const hasMore = state.trajectory?.hasMore === true
  const loadingOlder = state.trajectory?.loadingOlder === true
  if (hasMore || loadingOlder) {
    const history = document.createElement('div')
    history.className = 'trajectory-history'
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'trajectory-history-button'
    button.id = 'trajectory-load-earlier'
    button.disabled = loadingOlder || state.trajectoryLoading
    button.textContent = loadingOlder ? '正在加载更早的历史…' : '加载更早的历史'
    button.addEventListener('click', () => void loadEarlierTrajectory())
    history.appendChild(button)
    trajectoryItemsEl.appendChild(history)
  }
  if (items.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'trajectory-empty'
    empty.textContent = state.sessionId === ''
      ? '还没有会话。发送一条消息后，这里会显示系统提示词、上下文、思考和工具调用。'
      : '还没有轨迹。发送一条消息后，这里会显示系统提示词、上下文、思考和工具调用。'
    trajectoryItemsEl.appendChild(empty)
  } else {
    const ordered = [...items].sort((a, b) => a.seq - b.seq)
    const promptSeqs = ordered.filter((item) => item.kind === 'prompt').map((item) => item.seq)
    const requestsByStep = new Map()
    const assistantSteps = new Set()
    for (const item of ordered) {
      if (item.turn === null || item.step === null) continue
      const key = `${item.turn}:${item.step}`
      if (item.kind === 'request') requestsByStep.set(key, item)
      else if (item.kind === 'assistant') assistantSteps.add(key)
    }
    const attachedRequestSeqs = new Set()
    const requestByAssistantStep = new Map()
    for (const [key, request] of requestsByStep) {
      if (!assistantSteps.has(key)) continue
      attachedRequestSeqs.add(request.seq)
      requestByAssistantStep.set(key, request)
    }
    let lastTurn = null
    for (const item of ordered) {
      if (item.kind === 'request' && attachedRequestSeqs.has(item.seq)) continue
      if (item.turn !== null && item.turn !== lastTurn) {
        lastTurn = item.turn
        const turn = document.createElement('div')
        turn.className = 'trajectory-turn'
        turn.textContent = `第 ${item.turn} 轮`
        trajectoryItemsEl.appendChild(turn)
      }
      const previousPromptSeq =
        item.kind === 'prompt'
          ? item.previousSeq ?? promptSeqs[promptSeqs.indexOf(item.seq) - 1] ?? null
          : null
      const request = item.kind === 'assistant' && item.turn !== null && item.step !== null
        ? requestByAssistantStep.get(`${item.turn}:${item.step}`)
        : undefined
      trajectoryItemsEl.appendChild(renderTrajectoryRow(item, previousPromptSeq, request))
    }
  }
  if (prepend !== null) {
    trajectoryView.scrollTop = prepend.scrollTop + trajectoryView.scrollHeight - prepend.scrollHeight
  } else if (keepScroll) {
    trajectoryView.scrollTop = previousTop
  }
}

function renderTrajectoryRow(item, previousPromptSeq, request) {
  const row = document.createElement('article')
  row.className = `trajectory-row trajectory-${item.kind}`
  if (item.kind === 'context' && item.active) row.classList.add('active')
  let sideButton
  const role = document.createElement('div')
  role.className = 'trajectory-role'
  role.textContent = trajectoryRoleLabel(item)
  const body = document.createElement('div')
  body.className = 'trajectory-body'
  if (item.turn !== null && item.step !== null) {
    const step = document.createElement('span')
    step.className = 'trajectory-step'
    step.textContent = `step ${item.step}`
    body.appendChild(step)
  }

  if (item.kind === 'request') {
    body.appendChild(createRequestButton(item))
  } else if (item.kind === 'prompt') {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'trajectory-prompt-button'
    const title = document.createElement('span')
    title.textContent = promptTitle(item.change)
    const meta = document.createElement('span')
    meta.className = 'trajectory-prompt-meta'
    meta.textContent = [
      item.sections === undefined ? null : `${item.sections.length} 个段落`,
      item.toolsRecorded ? `${item.tools?.length ?? 0} 个工具` : '工具定义未记录',
    ].filter(Boolean).join(' · ')
    const hint = document.createElement('span')
    hint.className = 'trajectory-prompt-hint'
    hint.textContent = '查看详情 →'
    button.append(title, meta, hint)
    if (item.change !== 'initial') {
      button.addEventListener('click', () => void openPromptDialog(item.seq, 'update', previousPromptSeq))
    } else {
      button.addEventListener('click', () => void openPromptDialog(item.seq, 'system', previousPromptSeq))
    }
    body.appendChild(button)
  } else if (item.kind === 'user') {
    const text = document.createElement('div')
    text.className = 'trajectory-text'
    if (item.text.trim() !== '') text.appendChild(renderMarkdownWithFiles(item.text))
    const imagesBlock = renderToolImages(item.images)
    if (imagesBlock !== undefined) {
      imagesBlock.classList.add('trajectory-images')
      text.appendChild(imagesBlock)
    }
    const imageSummary = Array.isArray(item.images) && item.images.length > 0
      ? `${item.images.length} 张图片`
      : ''
    body.appendChild(trajectoryFold(trajectoryPreview(item.text) || imageSummary || '（空消息）', text))
  } else if (item.kind === 'context') {
    const details = document.createElement('details')
    details.className = `trajectory-context${item.active ? ' active' : ''}`
    const summary = document.createElement('summary')
    const label = document.createElement('span')
    label.textContent = contextLabel(item.source)
    const status = document.createElement('span')
    status.className = `trajectory-context-status${item.active ? ' active' : ' replaced'}`
    status.textContent = item.active
      ? '当前生效'
      : `已替换${item.replacedBy === undefined ? '' : ` by #${item.replacedBy}`}`
    summary.append(label, status)
    const pre = document.createElement('pre')
    pre.className = 'trajectory-context-text'
    pre.textContent = item.text
    details.append(summary, pre)
    body.appendChild(details)
  } else if (item.kind === 'assistant') {
    const content = document.createElement('div')
    content.className = 'trajectory-assistant-content'
    if (item.reasoning !== undefined && item.reasoning !== '') {
      const thinking = document.createElement('div')
      thinking.className = 'trajectory-thinking'
      const label = document.createElement('div')
      label.className = 'trajectory-thinking-title'
      label.textContent = '思考（模型输出，不进入请求）'
      const reasoning = document.createElement('div')
      reasoning.className = 'reasoning-text markdown'
      reasoning.appendChild(renderMarkdownWithFiles(item.reasoning))
      thinking.append(label, reasoning)
      content.appendChild(thinking)
    }
    if (item.text.trim() !== '') {
      const text = document.createElement('div')
      text.className = 'trajectory-text markdown'
      text.appendChild(renderMarkdownWithFiles(item.text))
      content.appendChild(text)
    } else if (item.reasoning === undefined) {
      const only = document.createElement('span')
      only.className = 'trajectory-muted'
      only.textContent = '（仅工具调用）'
      content.appendChild(only)
    }
    const summary = item.text.trim() !== ''
      ? trajectoryPreview(item.text)
      : item.reasoning !== undefined
        ? '思考过程'
        : '助手消息'
    body.appendChild(trajectoryFold(summary || '助手消息', content))
    if (request !== undefined) sideButton = createRequestButton(request, 'side')
  } else if (item.kind === 'tool') {
    body.appendChild(renderTrajectoryTool(item))
  } else if (item.kind === 'compaction') {
    const details = document.createElement('details')
    details.className = 'trajectory-compaction'
    const summary = document.createElement('summary')
    summary.textContent = `压缩：遮蔽 ${item.shadowed} 个节点`
    const pre = document.createElement('pre')
    pre.className = 'trajectory-compaction-summary'
    pre.textContent = item.summary || '（无摘要）'
    details.append(summary, pre)
    body.appendChild(details)
  } else {
    const text = document.createElement('div')
    text.className = 'trajectory-notice'
    text.textContent = item.text
    body.appendChild(text)
  }
  row.append(role, body)
  if (sideButton !== undefined) {
    row.classList.add('has-side')
    row.appendChild(sideButton)
  }
  return row
}

function createRequestButton(item, extraClass = '') {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = `trajectory-request-button${extraClass === '' ? '' : ` ${extraClass}`}`
  const title = document.createElement('span')
  title.textContent = '查看本次完整输入'
  const meta = document.createElement('span')
  meta.className = 'trajectory-request-meta'
  meta.textContent = item.requestId
  const hint = document.createElement('span')
  hint.className = 'trajectory-request-hint'
  hint.textContent = '查看 →'
  button.append(title, meta, hint)
  button.addEventListener('click', () => void openRequestDialog(item.requestId))
  return button
}

function trajectoryFold(summaryText, content) {
  const details = document.createElement('details')
  details.className = 'trajectory-fold'
  const summary = document.createElement('summary')
  summary.textContent = summaryText
  details.append(summary, content)
  return details
}

function trajectoryPreview(text, limit = 130) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat
}

function renderTrajectoryTool(item) {
  const details = document.createElement('details')
  details.className = `trajectory-tool${item.status === 'error' ? ' error' : ''}`
  const summary = document.createElement('summary')
  const name = document.createElement('span')
  name.className = 'trajectory-tool-name'
  name.textContent = item.name
  const meta = document.createElement('span')
  meta.className = 'trajectory-tool-meta'
  if (item.status === 'running') meta.textContent = '运行中…'
  else {
    const duration = item.durationMs === undefined ? '' : ` · ${item.durationMs}ms`
    meta.textContent = `${item.status === 'error' ? '失败' : '完成'}${duration}`
  }
  const args = document.createElement('span')
  args.className = 'trajectory-tool-args'
  const description = toolArgumentDescription(item.args)
  args.textContent = description === '' ? compactArgs(item.args) : `${description} · ${compactArgs(item.args)}`
  summary.append(name, meta, args)
  details.appendChild(summary)
  const body = document.createElement('div')
  body.className = 'trajectory-tool-body'
  if (item.args !== '') body.appendChild(trajectorySection('参数', item.args))
  const sourcesBlock = renderWebSources(item)
  if (sourcesBlock !== undefined) body.appendChild(sourcesBlock)
  const imagesBlock = renderToolImages(item.images)
  if (imagesBlock !== undefined) body.appendChild(imagesBlock)
  if (item.result !== undefined) body.appendChild(trajectorySection(item.status === 'error' ? '错误结果' : '结果', item.result))
  if (item.errorCode !== undefined) {
    const code = document.createElement('div')
    code.className = 'trajectory-muted'
    code.textContent = `错误码：${item.errorCode}`
    body.appendChild(code)
  }
  details.appendChild(body)
  return details
}

function trajectorySection(label, text) {
  const wrapper = document.createElement('div')
  wrapper.className = 'trajectory-tool-section'
  const heading = document.createElement('div')
  heading.className = 'trajectory-tool-section-title'
  heading.textContent = label
  const pre = document.createElement('pre')
  pre.textContent = truncate(text, 30_000)
  wrapper.append(heading, pre)
  return wrapper
}

function trajectoryRoleLabel(item) {
  switch (item.kind) {
    case 'request': return '请求'
    case 'prompt': return '系统'
    case 'user': return '用户'
    case 'context': return '上下文'
    case 'assistant': return '助手'
    case 'tool': return '工具'
    case 'compaction': return '压缩'
    default: return '系统'
  }
}

function promptTitle(change) {
  switch (change) {
    case 'initial': return '初始系统提示词'
    case 'system': return '系统提示词已更新'
    case 'tools': return '工具已更新'
    default: return '系统提示词和工具已更新'
  }
}

function contextLabel(source) {
  switch (source) {
    case 'runtime-context': return '运行时上下文'
    case 'time-context': return '时间上下文'
    case 'instructions-context': return '项目说明'
    case 'skills-context': return '技能目录'
    case 'job-notice': return '后台任务通知'
    case 'goal-round': return '目标轮次'
    case 'repeat-tool-reminder': return '重复调用提醒'
    case 'compaction-error': return '压缩错误'
    default: return source
  }
}

/* ───────────────────────────── 提示词对话框 ───────────────────────────── */

let promptDialogState = null

async function openPromptDialog(seq, tab, previousSeq = null) {
  if (tab === 'update' && previousSeq !== null && findTrajectoryItem(previousSeq) === undefined) {
    await ensureTrajectoryItem(previousSeq)
  }
  const item = findTrajectoryItem(seq)
  if (item === undefined || item.kind !== 'prompt') return
  const previousItem = previousSeq === null ? undefined : findTrajectoryItem(previousSeq)
  const previous = previousItem?.kind === 'prompt' ? previousItem : undefined
  promptDialogState = { item, previous, tab }
  el('prompt-dialog').showModal()
  renderPromptDialog()
}

function renderPromptDialog() {
  if (promptDialogState === null) return
  const { item, previous, tab } = promptDialogState
  el('prompt-dialog-title').textContent = promptTitle(item.change)
  el('prompt-dialog-meta').textContent = [
    item.turn === null ? null : `第 ${item.turn} 轮`,
    item.step === null ? null : `step ${item.step}`,
    new Date(item.time).toLocaleString(),
  ].filter(Boolean).join(' · ')
  const tabs = el('prompt-tabs')
  tabs.replaceChildren()
  const allowed = item.change === 'initial' ? ['system', 'tools'] : ['update', 'system', 'tools']
  for (const name of allowed) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = `prompt-tab${name === tab ? ' active' : ''}`
    button.textContent = name === 'update' ? '更新' : name === 'system' ? '系统提示词' : '工具'
    button.addEventListener('click', () => {
      promptDialogState.tab = name
      renderPromptDialog()
    })
    tabs.appendChild(button)
  }
  const content = el('prompt-dialog-content')
  content.replaceChildren()
  content.scrollTop = 0
  if (tab === 'update') content.appendChild(renderPromptUpdate(item, previous))
  else if (tab === 'system') content.appendChild(renderPromptSystem(item))
  else content.appendChild(renderPromptTools(item))
}

function renderPromptSystem(item) {
  const wrapper = document.createElement('div')
  wrapper.className = 'prompt-sections'
  if (item.system === null) {
    const note = document.createElement('p')
    note.className = 'muted'
    note.textContent = '还没有记录系统提示词。'
    wrapper.appendChild(note)
    return wrapper
  }
  if (item.sections === undefined || item.sections.length === 0) {
    const note = document.createElement('p')
    note.className = 'settings-note'
    note.textContent = '这条旧记录没有分段元数据，显示完整系统提示词。'
    const pre = document.createElement('pre')
    pre.className = 'prompt-pre'
    pre.textContent = item.system
    wrapper.append(note, pre)
    return wrapper
  }
  for (const section of item.sections) {
    const details = document.createElement('details')
    details.className = 'prompt-section'
    details.open = true
    const summary = document.createElement('summary')
    summary.textContent = `${section.name}  ·  ${section.chars} 字符`
    const pre = document.createElement('pre')
    pre.className = 'prompt-pre'
    pre.textContent = section.text
    details.append(summary, pre)
    wrapper.appendChild(details)
  }
  return wrapper
}

function renderPromptTools(item) {
  const wrapper = document.createElement('div')
  wrapper.className = 'prompt-tools'
  if (!item.toolsRecorded) {
    const note = document.createElement('p')
    note.className = 'muted'
    note.textContent = '这条记录没有工具定义快照（旧会话）。'
    wrapper.appendChild(note)
    return wrapper
  }
  const tools = item.tools ?? []
  if (tools.length === 0) {
    const note = document.createElement('p')
    note.className = 'muted'
    note.textContent = '本次请求没有可用工具。'
    wrapper.appendChild(note)
    return wrapper
  }
  for (const tool of tools) {
    const details = document.createElement('details')
    details.className = 'prompt-section'
    const summary = document.createElement('summary')
    summary.textContent = tool.name
    const description = document.createElement('p')
    description.className = 'prompt-tool-description'
    description.textContent = tool.description
    const pre = document.createElement('pre')
    pre.className = 'prompt-pre'
    pre.textContent = JSON.stringify(tool.parameters, null, 2)
    details.append(summary, description, pre)
    wrapper.appendChild(details)
  }
  return wrapper
}

function renderPromptUpdate(item, previous) {
  const wrapper = document.createElement('div')
  wrapper.className = 'prompt-update'
  if (previous === undefined) {
    const note = document.createElement('p')
    note.className = 'muted'
    note.textContent = item.change === 'initial' ? '这是首个提示词快照。' : '更早的提示词版本尚未加载。'
    wrapper.appendChild(note)
    return wrapper
  }
  const systemChanges = diffPromptSections(previous, item)
  const toolChanges = diffPromptTools(previous, item)
  if (systemChanges.length === 0 && toolChanges.length === 0) {
    const note = document.createElement('p')
    note.className = 'muted'
    note.textContent = '系统提示词和工具定义均未变化。'
    wrapper.appendChild(note)
    return wrapper
  }
  if (systemChanges.length > 0) {
    const heading = document.createElement('h3')
    heading.textContent = '系统提示词'
    wrapper.appendChild(heading)
    const list = document.createElement('div')
    list.className = 'prompt-diff-list'
    for (const change of systemChanges) {
      const row = document.createElement('div')
      row.className = `prompt-diff-row ${change.kind}`
      const badge = document.createElement('span')
      badge.className = 'prompt-diff-badge'
      badge.textContent = change.kind === 'added' ? '新增' : change.kind === 'removed' ? '移除' : '更新'
      const name = document.createElement('span')
      name.className = 'prompt-diff-name'
      name.textContent = change.name
      row.append(badge, name)
      if (change.previous !== undefined || change.next !== undefined) {
        const detail = document.createElement('details')
        detail.className = 'prompt-diff-detail'
        const summary = document.createElement('summary')
        summary.textContent = '查看新旧内容'
        const before = document.createElement('pre')
        before.textContent = change.previous ?? '（此前无此段）'
        const after = document.createElement('pre')
        after.textContent = change.next ?? '（已移除）'
        detail.append(summary, before, after)
        row.appendChild(detail)
      }
      list.appendChild(row)
    }
    wrapper.appendChild(list)
  }
  if (toolChanges.length > 0) {
    const heading = document.createElement('h3')
    heading.textContent = '工具'
    wrapper.appendChild(heading)
    const list = document.createElement('div')
    list.className = 'prompt-diff-list'
    for (const change of toolChanges) {
      const row = document.createElement('div')
      row.className = `prompt-diff-row ${change.kind}`
      const badge = document.createElement('span')
      badge.className = 'prompt-diff-badge'
      badge.textContent = change.kind === 'added' ? '新增' : change.kind === 'removed' ? '移除' : '更新'
      const name = document.createElement('span')
      name.className = 'prompt-diff-name'
      name.textContent = change.name
      const detail = document.createElement('details')
      detail.className = 'prompt-diff-detail'
      const summary = document.createElement('summary')
      summary.textContent = '查看 JSON 定义'
      const pre = document.createElement('pre')
      pre.textContent = JSON.stringify(change.tool, null, 2)
      detail.append(summary, pre)
      row.append(badge, name, detail)
      list.appendChild(row)
    }
    wrapper.appendChild(list)
  }
  return wrapper
}

function diffPromptSections(previous, item) {
  const before = new Map((previous.sections ?? []).map((section) => [section.name, section]))
  const after = new Map((item.sections ?? []).map((section) => [section.name, section]))
  const changes = []
  for (const [name, section] of after) {
    const old = before.get(name)
    if (old === undefined) changes.push({ kind: 'added', name, next: section.text, order: section.order })
    else if (old.text !== section.text || old.order !== section.order) {
      changes.push({ kind: 'changed', name, previous: old.text, next: section.text, order: section.order })
    }
  }
  for (const [name, section] of before) {
    if (!after.has(name)) changes.push({ kind: 'removed', name, previous: section.text, order: section.order })
  }
  if (previous.sections === undefined || item.sections === undefined) {
    if ((previous.system ?? '') !== (item.system ?? '')) {
      changes.push({ kind: 'changed', name: '系统提示词文本（旧记录无分段元数据）', previous: previous.system ?? '', next: item.system ?? '' })
    }
  }
  return changes
}

function diffPromptTools(previous, item) {
  if (!previous.toolsRecorded || !item.toolsRecorded) {
    if (previous.toolsRecorded !== item.toolsRecorded) {
      return [{ kind: item.toolsRecorded ? 'added' : 'removed', name: '工具定义快照', tool: item.tools ?? [] }]
    }
    return []
  }
  const before = new Map((previous.tools ?? []).map((tool) => [tool.name, tool]))
  const after = new Map((item.tools ?? []).map((tool) => [tool.name, tool]))
  const changes = []
  for (const [name, tool] of after) {
    const old = before.get(name)
    if (old === undefined) changes.push({ kind: 'added', name, tool })
    else if (JSON.stringify(old) !== JSON.stringify(tool)) changes.push({ kind: 'changed', name, tool })
  }
  for (const [name, tool] of before) {
    if (!after.has(name)) changes.push({ kind: 'removed', name, tool })
  }
  return changes
}

async function copyPromptDialog() {
  if (promptDialogState === null) return
  const { item, tab } = promptDialogState
  let text = ''
  if (tab === 'system') text = item.system ?? ''
  else if (tab === 'tools') text = JSON.stringify(item.tools ?? [], null, 2)
  else text = JSON.stringify(item, null, 2)
  try {
    await navigator.clipboard.writeText(text)
    toast('已复制当前内容', 'info')
  } catch {
    toast('复制失败：浏览器不允许访问剪贴板', 'error')
  }
}

/* ───────────────────────────── 单次请求详情 ───────────────────────────── */

let requestDialogState = null

async function openRequestDialog(requestId) {
  requestDialogState = { requestId, detail: null, error: null, loading: true, tab: 'input' }
  el('request-dialog').showModal()
  renderRequestDialog()
  try {
    const detail = await api(`/api/sessions/${state.sessionId}/requests/${encodeURIComponent(requestId)}`)
    if (requestDialogState?.requestId !== requestId) return
    requestDialogState = { ...requestDialogState, detail, error: null, loading: false }
  } catch (error) {
    if (requestDialogState?.requestId !== requestId) return
    requestDialogState = { ...requestDialogState, detail: null, error: error.message, loading: false }
  }
  if (el('request-dialog').open) renderRequestDialog()
}

function renderRequestDialog() {
  if (requestDialogState === null) return
  const { requestId, detail, error, loading, tab } = requestDialogState
  const title = el('request-dialog-title')
  const meta = el('request-dialog-meta')
  const tabs = el('request-tabs')
  const content = el('request-dialog-content')
  tabs.replaceChildren()
  content.replaceChildren()
  content.scrollTop = 0
  if (loading) {
    title.textContent = '本次请求'
    meta.textContent = requestId
    const note = document.createElement('p')
    note.className = 'muted'
    note.textContent = '正在加载完整输入…'
    content.appendChild(note)
    return
  }
  if (error !== null || detail === null) {
    title.textContent = '本次请求'
    meta.textContent = requestId
    const note = document.createElement('p')
    note.className = 'muted'
    note.textContent = `读取失败：${error ?? '请求不存在'}`
    content.appendChild(note)
    return
  }
  title.textContent = `第 ${detail.turn} 轮 · step ${detail.step}`
  meta.textContent = `${detail.requestId} · ${detail.header.provider}:${detail.header.model} · ${detail.messages.length} 条消息 · ${detail.header.tools.length} 个工具`
  for (const name of ['input', 'wire']) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = `prompt-tab${name === tab ? ' active' : ''}`
    button.textContent = name === 'input' ? '模型输入' : 'HTTP 请求体'
    button.addEventListener('click', () => {
      requestDialogState.tab = name
      renderRequestDialog()
    })
    tabs.appendChild(button)
  }
  if (tab === 'wire') content.appendChild(renderRequestWire(detail))
  else content.appendChild(renderRequestInput(detail))
}

function renderRequestInput(detail) {
  const wrapper = document.createElement('div')
  wrapper.className = 'request-input'
  const summary = document.createElement('div')
  summary.className = 'request-input-summary'
  summary.textContent = [
    `模型：${detail.header.provider}:${detail.header.model}`,
    `消息：${detail.messages.length}`,
    `工具：${detail.header.tools.length}`,
    detail.header.config === undefined
      ? '配置：未记录'
      : `temperature=${detail.header.config.temperature} · max_tokens=${detail.header.config.maxOutputTokens ?? '默认'} · stream=${detail.header.config.streaming}`,
  ].join(' · ')
  wrapper.appendChild(summary)

  const messagesHeading = document.createElement('h3')
  messagesHeading.textContent = `Messages（${detail.messages.length}）`
  wrapper.appendChild(messagesHeading)
  for (const message of detail.messages) {
    const isSystem = message.role === 'system'
    const block = document.createElement(isSystem ? 'section' : 'details')
    block.className = `request-message request-${message.role}`
    if (!isSystem) block.open = false
    const header = document.createElement(isSystem ? 'div' : 'summary')
    header.className = `request-message-header${isSystem ? '' : ' request-message-summary'}`
    const role = document.createElement('span')
    role.className = 'request-message-role'
    role.textContent = message.role
    header.appendChild(role)
    if (message.toolCallId !== undefined) {
      const callId = document.createElement('span')
      callId.className = 'request-message-meta'
      callId.textContent = `tool_call_id=${message.toolCallId}`
      header.appendChild(callId)
    }
    if (message.isError === true) {
      const error = document.createElement('span')
      error.className = 'request-message-error'
      error.textContent = '工具结果：失败'
      header.appendChild(error)
    }
    if (!isSystem) {
      const preview = document.createElement('span')
      preview.className = 'request-message-preview'
      preview.textContent = requestMessagePreview(message)
      header.appendChild(preview)
    }
    block.appendChild(header)
    const content = document.createElement('div')
    content.className = 'request-message-content'
    if (message.text !== '') {
      const text = document.createElement('pre')
      text.className = 'request-message-text'
      text.textContent = message.text
      content.appendChild(text)
    }
    const imagesBlock = renderToolImages(message.images)
    if (imagesBlock !== undefined) content.appendChild(imagesBlock)
    if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
      const details = document.createElement('details')
      details.className = 'request-tool-calls'
      const summary = document.createElement('summary')
      summary.textContent = `tool_calls（${message.toolCalls.length}）`
      const pre = document.createElement('pre')
      pre.textContent = JSON.stringify(message.toolCalls, null, 2)
      details.append(summary, pre)
      content.appendChild(details)
    }
    block.appendChild(content)
    wrapper.appendChild(block)
  }

  const toolsHeading = document.createElement('h3')
  toolsHeading.textContent = `工具定义（${detail.header.tools.length}）`
  wrapper.appendChild(toolsHeading)
  const toolsDetails = document.createElement('details')
  toolsDetails.className = 'request-tools'
  const toolsSummary = document.createElement('summary')
  toolsSummary.textContent = '展开完整 tools JSON schema'
  const toolsPre = document.createElement('pre')
  toolsPre.className = 'request-json'
  toolsPre.textContent = JSON.stringify(detail.header.tools, null, 2)
  toolsDetails.append(toolsSummary, toolsPre)
  wrapper.appendChild(toolsDetails)
  return wrapper
}

function requestMessagePreview(message) {
  const flat = String(message.text ?? '').replace(/\s+/g, ' ').trim()
  const parts = []
  if (flat !== '') parts.push(flat.length > 110 ? `${flat.slice(0, 110)}…` : flat)
  if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
    parts.push(`${message.toolCalls.length} 个 tool call`)
  }
  if (Array.isArray(message.images) && message.images.length > 0) {
    parts.push(`${message.images.length} 张图片`)
  }
  if (message.toolCallId !== undefined) parts.push(message.toolCallId)
  return parts.join(' · ') || '（空消息）'
}

function renderRequestWire(detail) {
  const wrapper = document.createElement('div')
  wrapper.className = 'request-wire'
  if (detail.wire === undefined) {
    const note = document.createElement('p')
    note.className = 'muted'
    note.textContent = detail.wireUnavailable ?? '该请求没有可预览的 HTTP 请求体。'
    wrapper.appendChild(note)
    return wrapper
  }
  const note = document.createElement('p')
  note.className = 'settings-note'
  note.textContent = `由 ${detail.wire.format} 适配器的纯序列化函数生成；不包含认证信息或 API key。`
  const pre = document.createElement('pre')
  pre.className = 'request-json'
  pre.textContent = JSON.stringify(detail.wire.body, null, 2)
  wrapper.append(note, pre)
  return wrapper
}

async function copyRequestDialog() {
  if (requestDialogState?.detail === null || requestDialogState?.detail === undefined) return
  const { detail, tab } = requestDialogState
  let text
  if (tab === 'wire') text = JSON.stringify(detail.wire?.body ?? null, 2)
  else text = JSON.stringify({ header: detail.header, messages: detail.messages }, null, 2)
  try {
    await navigator.clipboard.writeText(text)
    toast('已复制当前内容', 'info')
  } catch {
    toast('复制失败：浏览器不允许访问剪贴板', 'error')
  }
}

/* ───────────────────────────── SSE ───────────────────────────── */

function connectStream(id) {
  if (state.stream !== null) state.stream.close()
  const stream = new EventSource(withToken(`/api/sessions/${encodeURIComponent(id)}/stream`))
  state.stream = stream
  stream.addEventListener('session-event', () => {
    // 助手消息提交后，用投影替换瞬态文本。
    if (state.liveEl !== null) clearLive()
    scheduleRefresh()
  })
  stream.addEventListener('delta', (event) => {
    const data = JSON.parse(event.data)
    appendDelta(data.delta ?? '')
  })
  stream.addEventListener('reasoning', (event) => {
    const data = JSON.parse(event.data)
    appendReasoningDelta(data.delta ?? '')
  })
  stream.addEventListener('stream-reset', () => {
    if (state.liveEl === null) return
    clearLiveText()
  })
  stream.addEventListener('status', (event) => {
    const data = JSON.parse(event.data)
    if (data.state === 'running') state.running = true
    if (data.state === 'ended' || data.state === 'idle') state.running = false
    updateStatusChips()
    if (data.state === 'ended' || data.state === 'idle') {
      clearLive()
      scheduleRefresh()
    }
    if (data.usage !== undefined) {
      el('usage').textContent = formatUsage(data.usage)
    }
  })
  stream.addEventListener('tool', () => {
    if (state.liveEl !== null) clearLive()
    scheduleRefresh()
  })
  stream.addEventListener('compaction', () => scheduleRefresh())
  stream.addEventListener('approval', (event) => {
    enqueueApproval(JSON.parse(event.data))
  })
  stream.addEventListener('approval-settled', (event) => {
    const data = JSON.parse(event.data)
    if (state.currentApproval?.id === data.approvalId) closeApproval()
  })
  stream.addEventListener('question', (event) => {
    enqueueQuestion(JSON.parse(event.data))
  })
  stream.addEventListener('question-settled', (event) => {
    const data = JSON.parse(event.data)
    state.questions = state.questions.filter((entry) => entry.id !== data.questionId)
    closeQuestion(data.questionId)
  })
  stream.addEventListener('error', (event) => {
    try {
      const data = JSON.parse(event.data)
      toast(data.message ?? '运行出错', 'error')
    } catch {
      // EventSource 自身错误：浏览器会自动重连，这里只提示一次。
    }
  })
  stream.onerror = () => {
    if (stream.readyState === EventSource.CLOSED) {
      showBanner('实时连接已断开，正在尝试重连…')
    }
  }
  stream.onopen = () => hideBanner()
}

/* ───────────────────────────── 渲染 ───────────────────────────── */

function render(view) {
  const session = view.session
  el('session-title').textContent = session.title || '新会话'
  el('session-id').textContent = session.id
  el('session-id').title = session.id
  el('usage').textContent = formatUsage(view.usage)
  renderContext(view.context)
  el('counts').textContent = `${view.counts.nodes} 节点 · ${view.counts.messages} 消息 · ${view.counts.toolCalls} 工具调用`
  el('turn-info').textContent =
    view.status.state === 'running'
      ? `运行中 · turn ${view.status.turn ?? '-'} · step ${view.status.step ?? '-'}`
      : view.status.endedWith === undefined
        ? '待命'
        : view.status.endedWith === 'max-steps'
          ? '已结束 · max-steps（已收尾）'
          : `已结束 · ${view.status.endedWith}`
  updateStatusChips()
  renderPlan(view.todos)

  const hasItems = view.items.length > 0
  const showEmpty =
    !hasItems && !state.running && state.liveText === '' && state.liveReasoning === ''
  el('empty').classList.toggle('hidden', !showEmpty)

  // 重渲染时保留用户展开的工具卡片（否则每次事件都会收起）
  const openSeqs = new Set(
    [...itemsEl.querySelectorAll('details.tool[open]')].map((node) => node.dataset.seq).filter(Boolean),
  )
  itemsEl.replaceChildren()
  itemsEl.appendChild(renderChatItems(view.items))
  renderQuestionNav(view.items)
  for (const seq of openSeqs) {
    const node = itemsEl.querySelector(`details.tool[data-seq="${seq}"]`)
    if (node !== null) node.setAttribute('open', '')
  }

  if (state.running) {
    sendBtn.disabled = true
    stopBtn.disabled = false
    stopBtn.classList.remove('hidden')
    input.placeholder = 'agent 正在工作…（可以停止）'
  } else {
    updateSendState()
    stopBtn.classList.add('hidden')
    input.placeholder = '描述任务，Enter 发送，Shift+Enter 换行；支持粘贴图片'
  }
  if (state.running && state.liveEl === null) {
    // 等待/工具阶段：显示一个"思考中"占位。
    showLive()
    liveTextEl.replaceChildren(thinkingNode())
  }
}

/**
 * 聊天区把一段连续的助手/工具过程收进一个默认折叠块，只把该段最后一条
 * 助手消息当作最终回答展示。多个思考步骤不再把用户消息和最终回答隔得很远。
 */
function renderChatItems(items) {
  const fragment = document.createDocumentFragment()
  let index = 0
  while (index < items.length) {
    const item = items[index]
    if (isAssistantItem(item) || item.kind === 'tool') {
      let end = index
      while (end < items.length && (isAssistantItem(items[end]) || items[end].kind === 'tool')) end += 1
      fragment.appendChild(renderAgentSegment(items.slice(index, end)))
      index = end
      continue
    }
    fragment.appendChild(renderItem(item))
    index += 1
  }
  return fragment
}

function renderAgentSegment(segment) {
  const output = document.createDocumentFragment()
  const lastAssistantIndex = segment.findLastIndex(isAssistantItem)
  const hasFinal = lastAssistantIndex >= 0 && isAssistantItem(segment.at(-1))
  const finalIndex = hasFinal ? lastAssistantIndex : -1
  const processItems = finalIndex === -1
    ? segment
    : segment.filter((_, index) => index !== finalIndex)
  if (processItems.length > 0) {
    const details = document.createElement('details')
    details.className = 'assistant-process'
    const summary = document.createElement('summary')
    const steps = processItems.filter(isAssistantItem).length
    const tools = processItems.filter((item) => item.kind === 'tool').length
    const parts = []
    if (steps > 0) parts.push(`${steps} 个步骤`)
    if (tools > 0) parts.push(`${tools} 个工具调用`)
    summary.textContent = `执行过程 · ${parts.join(' · ')}`
    const content = document.createElement('div')
    content.className = 'assistant-process-content'
    for (const item of processItems) {
      content.appendChild(
        isAssistantItem(item) ? renderAssistantMessage(item, []) : renderTool(item),
      )
    }
    details.append(summary, content)
    output.appendChild(details)
  }
  if (finalIndex !== -1) output.appendChild(renderAssistantMessage(segment[finalIndex], []))
  return output
}

function isAssistantItem(item) {
  return item.kind === 'message' && item.role === 'assistant'
}

function renderItem(item) {
  if (item.kind === 'message') {
    if (item.role === 'assistant') return renderAssistantMessage(item, [])
    const node = document.createElement('article')
    node.className = `message ${item.role}`
    if (item.text.trim() !== '') {
      const body = document.createElement('div')
      body.className = 'markdown'
      body.appendChild(renderMarkdownWithFiles(item.text))
      node.appendChild(body)
    }
    const imagesBlock = renderToolImages(item.images)
    if (imagesBlock !== undefined) {
      imagesBlock.classList.add('message-images')
      node.appendChild(imagesBlock)
    }
    if (typeof item.startedAt === 'number') {
      const live = typeof item.endedAt !== 'number' &&
        state.view?.status?.state === 'running' &&
        (item.turn === undefined || item.turn === state.view.status.turn)
      const timing = document.createElement('div')
      timing.className = `message-timing${live ? ' live' : ''}`
      timing.dataset.start = String(item.startedAt)
      if (typeof item.endedAt === 'number') timing.dataset.end = String(item.endedAt)
      timing.textContent = formatMessageTiming(item, live)
      node.appendChild(timing)
    }
    node.dataset.seq = String(item.seq)
    return node
  }
  if (item.kind === 'tool') return renderTool(item)
  if (item.kind === 'changes') return renderChanges(item)
  if (item.kind === 'notice') {
    const node = document.createElement('div')
    node.className = 'notice'
    const badge = document.createElement('span')
    badge.className = 'notice-badge'
    badge.textContent = labelForSource(item.source)
    const text = document.createElement('span')
    text.textContent = item.text
    node.append(badge, text)
    return node
  }
  if (item.kind !== 'compaction') {
    const unknown = document.createElement('div')
    unknown.className = 'notice'
    unknown.textContent = `未知视图条目：${String(item.kind)}`
    return unknown
  }
  const node = document.createElement('div')
  node.className = 'compaction'
  node.innerHTML = ''
  const line = document.createElement('span')
  line.textContent = `✂ 压缩：遮蔽 ${item.shadowed} 个节点`
  node.appendChild(line)
  if (item.summary) {
    const details = document.createElement('details')
    const summary = document.createElement('summary')
    summary.textContent = '查看摘要'
    const pre = document.createElement('pre')
    pre.textContent = item.summary
    details.append(summary, pre)
    node.appendChild(details)
  }
  return node
}

/**
 * 助手的一条消息 + 紧随其后的工具卡片合并成一个默认折叠的活动块。
 * 思考文字和工具调用仍然是不同内容，只是减少聊天区默认占据的空间。
 */
function renderAssistantMessage(item, tools) {
  const node = document.createElement('article')
  node.className = 'message assistant'
  node.dataset.seq = String(item.seq)
  const hasReasoning = item.reasoning !== undefined && item.reasoning !== ''
  if (hasReasoning || tools.length > 0) {
    const details = document.createElement('details')
    details.className = 'assistant-activity'
    const summary = document.createElement('summary')
    const parts = []
    if (hasReasoning) parts.push('思考过程')
    if (tools.length > 0) parts.push(`${tools.length} 个工具调用`)
    summary.textContent = parts.join(' · ')
    details.appendChild(summary)
    if (hasReasoning) {
      const reasoning = document.createElement('div')
      reasoning.className = 'reasoning-text markdown assistant-activity-reasoning'
      reasoning.appendChild(renderMarkdownWithFiles(item.reasoning))
      details.appendChild(reasoning)
    }
    if (tools.length > 0) {
      const toolList = document.createElement('div')
      toolList.className = 'assistant-tools'
      for (const tool of tools) toolList.appendChild(renderTool(tool))
      details.appendChild(toolList)
    }
    node.appendChild(details)
  }
  if (item.text.trim() !== '') {
    const body = document.createElement('div')
    body.className = 'markdown'
    body.appendChild(renderMarkdownWithFiles(item.text))
    node.appendChild(body)
  }
  return node
}

function renderTool(item) {
  const details = document.createElement('details')
  details.className = `tool${item.isError ? ' error' : ''}`
  details.dataset.seq = String(item.seq)
  const summary = document.createElement('summary')

  const icon = document.createElement('span')
  icon.className = 'tool-icon'
  icon.textContent = iconForTool(item.name)

  const name = document.createElement('span')
  name.className = 'tool-name'
  name.textContent = item.name

  const meta = document.createElement('span')
  meta.className = 'tool-meta'
  const duration = item.durationMs === undefined ? '' : `${item.durationMs}ms`
  const status = item.isError ? '失败' : duration
  meta.textContent = status
  if (item.isError) meta.classList.add('error-text')

  const args = document.createElement('span')
  args.className = 'tool-args'
  const description = toolArgumentDescription(item.args)
  args.textContent = description === '' ? compactArgs(item.args) : `${description} · ${compactArgs(item.args)}`

  summary.append(icon, name, meta, args)
  details.appendChild(summary)

  const body = document.createElement('div')
  body.className = 'tool-body'
  const argsBlock = section('参数', item.args || '（无）')
  const sourcesBlock = renderWebSources(item)
  const imagesBlock = renderToolImages(item.images)
  const resultBlock = section('结果', item.result || '（无输出）')
  body.append(
    argsBlock,
    ...(sourcesBlock === undefined ? [] : [sourcesBlock]),
    ...(imagesBlock === undefined ? [] : [imagesBlock]),
    resultBlock,
  )
  details.appendChild(body)
  return details
}

function renderToolImages(images) {
  if (!Array.isArray(images) || images.length === 0) return undefined
  const wrapper = document.createElement('div')
  wrapper.className = 'tool-images'
  for (const image of images) {
    if (typeof image !== 'object' || image === null || typeof image.dataBase64 !== 'string') continue
    const img = document.createElement('img')
    img.className = 'tool-image'
    img.loading = 'lazy'
    img.alt = typeof image.name === 'string' ? image.name : 'image'
    const mediaType = typeof image.mediaType === 'string' ? image.mediaType : 'image/png'
    img.src = `data:${mediaType};base64,${image.dataBase64}`
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'tool-image-button'
    button.title = '点击查看大图'
    const details = []
    if (typeof image.mediaType === 'string') details.push(image.mediaType)
    if (typeof image.width === 'number' && typeof image.height === 'number') details.push(`${image.width}×${image.height}`)
    if (typeof image.bytes === 'number') details.push(formatBytes(image.bytes))
    button.appendChild(img)
    button.addEventListener('click', () => openImagePreview(img.src, img.alt, details.join(' · ')))
    wrapper.appendChild(button)
  }
  return wrapper.childElementCount === 0 ? undefined : wrapper
}

function openImagePreview(src, name, detail) {
  const dialog = el('image-dialog')
  const img = el('image-dialog-img')
  img.src = src
  img.alt = name || '图片预览'
  el('image-dialog-meta').textContent = [name, detail].filter((part) => typeof part === 'string' && part !== '').join(' · ')
  if (!dialog.open) dialog.showModal()
}

function renderWebSources(item) {
  if (item.name !== 'web_search' || item.metadata === undefined) return undefined
  const sources = item.metadata.sources
  if (!Array.isArray(sources) || sources.length === 0) return undefined
  const wrapper = document.createElement('div')
  wrapper.className = 'tool-section'
  const heading = document.createElement('div')
  heading.className = 'tool-section-title'
  const queries = Array.isArray(item.metadata.queries) ? item.metadata.queries.join(' | ') : ''
  const provider = typeof item.metadata.provider === 'string' ? item.metadata.provider : ''
  const cached = item.metadata.cached === true ? ' · 缓存' : ''
  heading.textContent = `来源${queries === '' ? '' : ` · ${queries}`}${provider === '' ? '' : ` · ${provider}`}${cached}`
  const list = document.createElement('div')
  list.className = 'web-source-list'
  for (const source of sources) {
    if (typeof source !== 'object' || source === null || typeof source.url !== 'string') continue
    const row = document.createElement('div')
    row.className = 'web-source'
    const link = document.createElement('a')
    link.href = source.url
    link.target = '_blank'
    link.rel = 'noopener noreferrer'
    link.textContent = typeof source.title === 'string' && source.title !== '' ? source.title : source.url
    const url = document.createElement('div')
    url.className = 'web-source-url'
    url.textContent = source.url
    row.append(link, url)
    const description = typeof source.summary === 'string' && source.summary !== ''
      ? source.summary
      : typeof source.snippet === 'string' ? source.snippet : ''
    if (description !== '') {
      const summary = document.createElement('div')
      summary.className = 'web-source-summary'
      summary.textContent = description
      row.appendChild(summary)
    }
    list.appendChild(row)
  }
  wrapper.append(heading, list)
  return wrapper
}

function section(label, text) {
  const wrapper = document.createElement('div')
  wrapper.className = 'tool-section'
  const heading = document.createElement('div')
  heading.className = 'tool-section-title'
  heading.textContent = label
  const pre = document.createElement('pre')
  pre.textContent = truncate(text, 20000)
  wrapper.append(heading, pre)
  return wrapper
}

function renderPlan(todos) {
  const plan = el('plan')
  if (todos === undefined || todos.length === 0) {
    plan.classList.add('hidden')
    plan.replaceChildren()
    return
  }
  plan.classList.remove('hidden')
  plan.replaceChildren()
  const done = todos.filter((todo) => todo.status === 'completed').length
  const header = document.createElement('div')
  header.className = 'plan-header'
  const title = document.createElement('span')
  title.textContent = `计划 ${done}/${todos.length}`
  const bar = document.createElement('div')
  bar.className = 'plan-bar'
  const fill = document.createElement('div')
  fill.style.width = `${todos.length === 0 ? 0 : Math.round((done / todos.length) * 100)}%`
  bar.appendChild(fill)
  header.append(title, bar)
  const list = document.createElement('div')
  list.className = 'plan-items'
  for (const todo of todos) {
    const row = document.createElement('span')
    row.className = `plan-item ${todo.status}`
    row.textContent = `${todo.status === 'completed' ? '✓' : todo.status === 'in_progress' ? '◐' : '○'} ${todo.content}`
    list.appendChild(row)
  }
  plan.append(header, list)
}

function renderChanges(item) {
  const card = document.createElement('section')
  card.className = 'changes-card'
  card.dataset.seq = String(item.seq)
  const header = document.createElement('div')
  header.className = 'changes-head'
  const icon = document.createElement('span')
  icon.className = 'changes-icon'
  icon.textContent = '</>'
  const heading = document.createElement('div')
  heading.className = 'changes-heading'
  const title = document.createElement('div')
  title.className = 'changes-title'
  const single = item.total === 1 && item.files.length === 1 ? item.files[0] : undefined
  title.textContent = single === undefined ? `已编辑 ${item.total} 个文件` : `已编辑 ${single.path}`
  const stats = document.createElement('div')
  stats.className = 'changes-stats'
  let additions = 0
  let deletions = 0
  let hasCounts = false
  for (const file of item.files) {
    if (typeof file.additions === 'number') {
      additions += file.additions
      hasCounts = true
    }
    if (typeof file.deletions === 'number') deletions += file.deletions
  }
  if (hasCounts) stats.textContent = `+${additions} -${deletions}`
  heading.append(title, stats)
  header.append(icon, heading)
  const list = document.createElement('div')
  list.className = 'changes-list'
  const renderList = (expanded) => {
    list.replaceChildren()
    const limit = expanded ? item.files.length : Math.min(item.files.length, CHANGES_PREVIEW_LIMIT)
    for (let index = 0; index < limit; index += 1) {
      const file = item.files[index]
      if (file === undefined) continue
      const row = document.createElement('button')
      row.type = 'button'
      row.className = 'changes-row'
      row.title = '查看本轮开始到结束的版本对比'
      const path = document.createElement('span')
      path.className = 'changes-path'
      path.textContent = file.path
      const stat = document.createElement('span')
      stat.className = 'changes-stat'
      if (file.binary === true) {
        stat.textContent = '二进制'
      } else if (typeof file.additions === 'number' || typeof file.deletions === 'number') {
        stat.textContent = `+${file.additions ?? 0} -${file.deletions ?? 0}`
        const add = document.createElement('span')
        add.className = 'changes-add'
        add.textContent = `+${file.additions ?? 0}`
        const del = document.createElement('span')
        del.className = 'changes-del'
        del.textContent = `-${file.deletions ?? 0}`
        stat.replaceChildren(add, del)
      }
      row.append(path, stat)
      row.addEventListener('click', () => void openChangesDiff(item.turn, index, file))
      list.appendChild(row)
    }
    if (item.files.length > CHANGES_PREVIEW_LIMIT) {
      const toggle = document.createElement('button')
      toggle.type = 'button'
      toggle.className = 'changes-toggle'
      toggle.textContent = expanded ? '收起' : `展开全部 ${item.files.length} 个文件`
      toggle.addEventListener('click', () => renderList(!expanded))
      list.appendChild(toggle)
    }
  }
  renderList(false)
  card.append(header, list)
  if (item.truncated === true) {
    const note = document.createElement('div')
    note.className = 'changes-note'
    note.textContent = `仅显示前 ${item.files.length}/${item.total} 个文件`
    card.appendChild(note)
  }
  return card
}

async function openChangesDiff(turn, index, file) {
  const dialog = el('changes-dialog')
  el('changes-title').textContent = file.path
  el('changes-meta').textContent = `turn ${turn} · 本轮开始 → 结束`
  const box = el('changes-diff')
  box.replaceChildren()
  box.textContent = '正在加载对比…'
  if (!dialog.open) dialog.showModal()
  try {
    const detail = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/changes/${turn}/${index}`)
    if (detail.path !== undefined) el('changes-title').textContent = detail.path
    if (detail.binary === true) {
      box.textContent = '二进制文件，无法显示文本对比'
      return
    }
    if (detail.truncated === true) el('changes-meta').textContent += '（对比已截断）'
    if (typeof detail.diff !== 'string' || detail.diff === '') {
      box.textContent = '该文件没有可显示的文本对比'
      return
    }
    renderDiffText(box, detail.diff)
  } catch (error) {
    box.textContent = `无法读取对比：${error.message}`
  }
}

function renderDiffText(container, diff) {
  container.replaceChildren()
  for (const line of diff.split('\n')) {
    const row = document.createElement('div')
    row.className = 'diff-line'
    if (line.startsWith('@@')) row.classList.add('hunk')
    else if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git') || line.startsWith('index ')) {
      row.classList.add('meta')
    } else if (line.startsWith('+')) row.classList.add('add')
    else if (line.startsWith('-')) row.classList.add('del')
    row.textContent = line === '' ? ' ' : line
    container.appendChild(row)
  }
}


function renderSessions() {
  const container = el('sessions')
  container.replaceChildren()
  if (state.sessions.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'sessions-empty'
    empty.textContent = '还没有会话'
    container.appendChild(empty)
    return
  }
  for (const session of state.sessions) {
    const item = document.createElement('div')
    item.className = `session-item${session.id === state.sessionId ? ' active' : ''}`
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'session-open'
    const dot = document.createElement('span')
    dot.className = `dot ${session.lastStatus}`
    const text = document.createElement('span')
    text.className = 'session-text'
    const title = document.createElement('span')
    title.className = 'session-title'
    title.textContent = session.title
    const meta = document.createElement('span')
    meta.className = 'session-meta'
    meta.textContent = `${relativeTime(session.updatedAt)} · ${session.turns} 轮`
    text.append(title, meta)
    button.append(dot, text)
    button.addEventListener('click', () => void openSession(session.id))
    const rename = document.createElement('button')
    rename.type = 'button'
    rename.className = 'session-rename-btn'
    rename.title = '重命名会话'
    rename.setAttribute('aria-label', `重命名会话 ${session.title}`)
    rename.textContent = '✎'
    rename.addEventListener('click', (event) => {
      event.stopPropagation()
      openRenameDialog(session)
    })
    item.append(button, rename)
    container.appendChild(item)
  }
}

function openRenameDialog(session) {
  state.renameSessionId = session.id
  const input = el('rename-input')
  input.value = session.title === '（未命名会话）' ? '' : session.title
  el('rename-dialog').showModal()
  setTimeout(() => {
    input.focus()
    input.select()
  }, 0)
}

async function saveRename() {
  const id = state.renameSessionId
  if (id === null) return
  const input = el('rename-input')
  const title = input.value.trim()
  const saveBtn = el('rename-save')
  saveBtn.disabled = true
  try {
    const result = await api(`/api/sessions/${encodeURIComponent(id)}/rename`, {
      method: 'POST',
      body: JSON.stringify({ title }),
    })
    el('rename-dialog').close()
    const session = state.sessions.find((item) => item.id === id)
    if (session !== undefined) session.title = result.title
    if (state.sessionId === id) {
      if (state.view !== null) state.view.session.title = result.title
      el('session-title').textContent = result.title || '新会话'
    }
    renderSessions()
    toast('已重命名会话', 'info')
  } catch (error) {
    toast(`重命名失败：${error.message}`, 'error')
  } finally {
    saveBtn.disabled = false
  }
}

function updateStatusChips() {
  const chip = el('status-chip')
  const status = state.view?.status
  if (state.running) {
    chip.textContent = status?.turn === undefined ? '运行中' : `运行中 · turn ${status.turn}`
    chip.className = 'chip running'
  } else if (status?.state === 'ended') {
    chip.textContent =
      status.endedWith === 'error' ? '出错' : status.endedWith === 'max-steps' ? '步数用尽' : '已完成'
    chip.className = `chip ${status.endedWith === 'error' || status.endedWith === 'max-steps' ? 'error' : 'done'}`
  } else {
    chip.textContent = '待命'
    chip.className = 'chip'
  }
}

function renderEmpty() {
  el('empty').classList.remove('hidden')
  el('session-title').textContent = '新会话'
  el('session-id').textContent = ''
  el('counts').textContent = ''
  el('turn-info').textContent = '待命'
  state.view = null
  state.running = false
  updateStatusChips()
  renderPlan([])
  renderContext(undefined)
  renderQuestionNav([])
}

/* ───────────────────────────── 流式与发送 ───────────────────────────── */

function showLive() {
  state.liveEl = liveEl
  liveEl.classList.remove('hidden')
  clearLiveText()
  if (state.pinned) scrollToBottom()
}

function clearLiveText() {
  state.liveText = ''
  state.liveReasoning = ''
  liveTextEl.replaceChildren()
  liveReasoningTextEl.replaceChildren()
  liveReasoningEl.classList.add('hidden')
}

function clearLive() {
  state.liveEl = null
  state.liveText = ''
  state.liveReasoning = ''
  liveEl.classList.add('hidden')
  liveTextEl.replaceChildren()
  liveReasoningTextEl.replaceChildren()
  liveReasoningEl.classList.add('hidden')
}

function appendDelta(delta) {
  if (delta === '') return
  if (state.liveEl === null) showLive()
  state.liveText += delta
  if (state.pinned) scrollToBottom()
  scheduleLiveRender()
}

function appendReasoningDelta(delta) {
  if (delta === '') return
  if (state.liveEl === null) showLive()
  if (state.liveReasoning === '' && state.liveText === '') {
    liveTextEl.replaceChildren()
  }
  state.liveReasoning += delta
  if (state.pinned) scrollToBottom()
  scheduleLiveRender()
}

let liveRenderQueued = false
function scheduleLiveRender() {
  if (liveRenderQueued) return
  liveRenderQueued = true
  requestAnimationFrame(() => {
    liveRenderQueued = false
    if (state.liveEl === null) return
    if (state.liveReasoning === '') {
      liveReasoningEl.classList.add('hidden')
      liveReasoningTextEl.replaceChildren()
    } else {
      liveReasoningEl.classList.remove('hidden')
      liveReasoningTextEl.replaceChildren(renderMarkdownWithFiles(state.liveReasoning))
    }
    liveTextEl.replaceChildren(renderMarkdownWithFiles(state.liveText))
    if (state.pinned) scrollToBottom()
  })
}

function thinkingNode() {
  const wrapper = document.createElement('div')
  wrapper.className = 'thinking'
  for (let index = 0; index < 3; index += 1) {
    const dot = document.createElement('span')
    dot.className = 'thinking-dot'
    dot.style.animationDelay = `${index * 0.15}s`
    wrapper.appendChild(dot)
  }
  const label = document.createElement('span')
  label.textContent = '正在处理'
  wrapper.appendChild(label)
  return wrapper
}

async function send() {
  const text = input.value.trim()
  if ((text === '' && state.attachments.length === 0) || state.running) return
  // 空工作区第一次发消息时，先建会话再发，避免用户必须先点“新会话”。
  if (state.sessionId === '') {
    const id = await createSession()
    if (id === null) return
  }
  const images = state.attachments.map(({ mediaType, dataBase64, name }) => ({ mediaType, dataBase64, name }))
  input.value = ''
  state.attachments = []
  renderAttachments()
  autoResize()
  state.pinned = true
  el('empty').classList.add('hidden')
  showLive()
  liveTextEl.replaceChildren(thinkingNode())
  state.running = true
  updateStatusChips()
  sendBtn.disabled = true
  stopBtn.classList.remove('hidden')
  try {
    await api(`/api/sessions/${state.sessionId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ text, ...(images.length > 0 ? { images } : {}) }),
    })
    scheduleRefresh()
  } catch (error) {
    state.running = false
    clearLive()
    updateStatusChips()
    toast(error.message, 'error')
  }
}

function updateSendState() {
  sendBtn.disabled = state.running || (input.value.trim() === '' && state.attachments.length === 0)
}

function handlePaste(event) {
  const clipboard = event.clipboardData
  if (clipboard === undefined || clipboard === null) return
  const files = []
  for (const item of clipboard.items ?? []) {
    if (item.kind === 'file' && String(item.type).startsWith('image/')) {
      const file = item.getAsFile()
      if (file !== null) files.push(file)
    }
  }
  if (files.length === 0) return
  event.preventDefault()
  void addImageFiles(files)
}

async function addImageFiles(files) {
  for (const file of files) {
    if (state.attachments.length >= MAX_ATTACHMENTS) {
      toast(`一次最多附带 ${MAX_ATTACHMENTS} 张图片`, 'error')
      break
    }
    if (file.size > MAX_IMAGE_BYTES) {
      toast(`图片 ${file.name || '剪贴板图片'} 超过 5MB，无法添加`, 'error')
      continue
    }
    try {
      const dataUrl = await readFileAsDataUrl(file)
      const match = /^data:([^;,]+)?;base64,(.*)$/.exec(dataUrl)
      if (match === null) {
        toast('无法读取剪贴板图片', 'error')
        continue
      }
      const dataBase64 = match[2] ?? ''
      const mediaType = imageMediaTypeFromBase64(dataBase64)
      if (mediaType === undefined) {
        toast('仅支持粘贴 PNG / JPEG / WebP / GIF 图片', 'error')
        continue
      }
      const extension = mediaType === 'image/jpeg' ? 'jpg' : mediaType.split('/')[1]
      const name = file.name && file.name !== 'image.png'
        ? file.name
        : `pasted-${Date.now()}.${extension}`
      state.attachments.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name,
        mediaType,
        dataBase64,
        bytes: file.size,
        previewUrl: `data:${mediaType};base64,${dataBase64}`,
      })
    } catch (error) {
      toast(`添加图片失败：${error instanceof Error ? error.message : String(error)}`, 'error')
    }
  }
  renderAttachments()
  updateSendState()
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('读取失败'))
    reader.readAsDataURL(file)
  })
}

function imageMediaTypeFromBase64(dataBase64) {
  try {
    const bytes = Array.from(atob(dataBase64.slice(0, 32)), (char) => char.charCodeAt(0))
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif'
    if (
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) return 'image/webp'
  } catch {
    // 非法 base64 直接视为不支持的图片。
  }
  return undefined
}

function renderAttachments() {
  attachmentsEl.replaceChildren()
  attachmentsEl.classList.toggle('hidden', state.attachments.length === 0)
  for (const attachment of state.attachments) {
    const item = document.createElement('div')
    item.className = 'composer-attachment'
    const img = document.createElement('img')
    img.src = attachment.previewUrl
    img.alt = attachment.name
    const meta = document.createElement('span')
    meta.className = 'composer-attachment-meta'
    meta.textContent = `${attachment.name} · ${formatBytes(attachment.bytes)}`
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'composer-attachment-remove'
    remove.setAttribute('aria-label', `移除 ${attachment.name}`)
    remove.textContent = '×'
    remove.addEventListener('click', () => {
      state.attachments = state.attachments.filter((candidate) => candidate.id !== attachment.id)
      renderAttachments()
      updateSendState()
    })
    item.append(img, meta, remove)
    attachmentsEl.appendChild(item)
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

async function cancel() {
  if (!state.running) return
  stopBtn.disabled = true
  try {
    await api(`/api/sessions/${state.sessionId}/cancel`, { method: 'POST', body: '{}' })
    toast('已请求停止', 'info')
  } catch (error) {
    toast(`停止失败：${error.message}`, 'error')
  } finally {
    stopBtn.disabled = false
  }
}

/* ───────────────────────────── 审批 ───────────────────────────── */

function enqueueApproval(request) {
  if (state.knownApprovals.has(request.id)) return
  state.knownApprovals.add(request.id)
  state.approvals.push(request)
  if (state.currentApproval === null) showNextApproval()
  toast('有一个工具调用等待批准', 'info')
}

function showNextApproval() {
  const next = state.approvals.shift()
  if (next === undefined) {
    state.currentApproval = null
    return
  }
  state.currentApproval = next
  el('approval-tool').textContent = next.tool
  el('approval-reason').textContent = next.reason
  el('approval-args').textContent = next.argsPreview
  el('approval-session').textContent = next.sessionId === state.sessionId
    ? ''
    : `来源会话：${next.sessionId}`
  const dialog = el('approval-dialog')
  if (!dialog.open) dialog.showModal()
}

async function resolveApproval(approved) {
  const current = state.currentApproval
  if (current === null) return
  try {
    await api(`/api/approvals/${encodeURIComponent(current.id)}`, {
      method: 'POST',
      body: JSON.stringify({ approved }),
    })
  } catch (error) {
    toast(`提交审批决定失败：${error.message}`, 'error')
  } finally {
    closeApproval()
  }
}

function closeApproval() {
  el('approval-dialog').close()
  state.currentApproval = null
  showNextApproval()
}

/* ───────────────────────────── 提问 ───────────────────────────── */

function enqueueQuestion(request) {
  if (state.knownQuestions.has(request.id)) return
  state.knownQuestions.add(request.id)
  state.questions.push(request)
  if (state.currentQuestion === null) showNextQuestion()
  toast('模型有一个问题等你回答', 'info')
}

function showNextQuestion() {
  const next = state.questions.shift()
  if (next === undefined) {
    state.currentQuestion = null
    return
  }
  state.currentQuestion = next
  const list = el('question-list')
  list.replaceChildren()
  for (const question of next.questions) {
    const block = document.createElement('div')
    block.className = 'question-item'
    block.dataset.questionId = question.id
    if (question.header !== undefined) {
      const kicker = document.createElement('div')
      kicker.className = 'dialog-label'
      kicker.textContent = question.header
      block.appendChild(kicker)
    }
    const title = document.createElement('p')
    title.className = 'question-text'
    title.textContent = question.question
    block.appendChild(title)
    const choices = question.options ?? []
    for (const option of choices) {
      const label = document.createElement('label')
      label.className = 'question-option'
      const inputEl = document.createElement('input')
      inputEl.type = question.multiSelect === true ? 'checkbox' : 'radio'
      inputEl.name = `question-${next.id}-${question.id}`
      inputEl.value = option.label
      const text = document.createElement('span')
      text.textContent = option.description === undefined ? option.label : `${option.label} — ${option.description}`
      label.append(inputEl, text)
      block.appendChild(label)
    }
    const custom = document.createElement('input')
    custom.type = 'text'
    custom.className = 'question-custom'
    custom.placeholder = choices.length === 0 ? '输入回答（留空跳过）' : '或输入自定义回答'
    block.appendChild(custom)
    list.appendChild(block)
  }
  const dialog = el('question-dialog')
  if (!dialog.open) dialog.showModal()
}

function collectAnswers(skipAll) {
  const current = state.currentQuestion
  if (current === null) return []
  return [...el('question-list').querySelectorAll('.question-item')].map((block) => {
    const id = block.dataset.questionId ?? ''
    if (skipAll) return { id, selected: [] }
    const selected = [...block.querySelectorAll('input[type=radio]:checked, input[type=checkbox]:checked')].map(
      (inputEl) => inputEl.value,
    )
    const customInput = block.querySelector('input.question-custom')
    const custom = customInput === null ? '' : customInput.value.trim()
    const isMulti = block.querySelector('input[type=checkbox]') !== null
    // 单选时自定义回答取代选项；多选时与选项并存。
    const picked = !isMulti && custom !== '' ? [] : selected
    return { id, selected: picked, ...(custom === '' ? {} : { custom }) }
  })
}

async function submitQuestion(skipAll) {
  const current = state.currentQuestion
  if (current === null) return
  const answers = collectAnswers(skipAll)
  try {
    await api(`/api/questions/${encodeURIComponent(current.id)}`, {
      method: 'POST',
      body: JSON.stringify({ answers }),
    })
    closeQuestion(current.id)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    // 404 表示问题已被其他页面/超时结算；其他错误保留弹窗，让用户重试。
    if (message.startsWith('404 ')) {
      toast('这个问题已经被处理或已超时', 'info')
      closeQuestion(current.id)
      return
    }
    toast(`提交回答失败：${message}`, 'error')
  }
}

function closeQuestion(questionId) {
  // settled SSE 可能先于 POST 响应到达；只有当前问题匹配时才关闭并切到下一题。
  if (questionId !== undefined && state.currentQuestion?.id !== questionId) return
  const dialog = el('question-dialog')
  if (dialog.open) dialog.close()
  state.currentQuestion = null
  showNextQuestion()
}

/* ───────────────────────────── 主题与运行设置 ───────────────────────────── */

function initTheme() {
  let stored = 'dark'
  try {
    const value = localStorage.getItem(THEME_KEY)
    if (value !== null && THEME_META[value] !== undefined) stored = value
  } catch {
    // localStorage 不可用时只影响记忆，不影响本次主题
  }
  applyTheme(stored, { persist: false })
}

function applyTheme(mode, { persist = true } = {}) {
  const info = THEME_META[mode] ?? THEME_META.dark
  const next = info.id
  state.themeMode = next
  if (persist) {
    try {
      localStorage.setItem(THEME_KEY, next)
    } catch {
      // 忽略：主题仍会在本次页面生效
    }
  }
  const dark = info.mode === 'dark'
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  document.documentElement.dataset.themeId = next
  document.documentElement.dataset.themeMode = next

  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta !== null) meta.setAttribute('content', info.color)

  const button = el('theme-toggle')
  if (button !== null) {
    const icon = el('theme-toggle-icon')
    if (icon !== null) icon.textContent = info.icon
    const label = el('theme-toggle-label')
    if (label !== null) label.textContent = `主题 · ${info.label}`
    button.title = `主题：${info.label}（点击选择）`
    button.setAttribute('aria-label', `主题：${info.label}`)
  }
  const select = el('settings-theme')
  if (select !== null) select.value = next
  renderThemeMenu()
}

function toggleThemeMenu(open) {
  const menu = el('theme-menu')
  if (menu === null) return
  menu.classList.toggle('hidden', !open)
  el('theme-toggle')?.setAttribute('aria-expanded', String(open))
}

function renderThemeMenu() {
  const menu = el('theme-menu')
  if (menu === null) return
  menu.replaceChildren()
  for (const theme of THEMES) {
    const active = theme.id === state.themeMode
    const button = document.createElement('button')
    button.type = 'button'
    button.className = `theme-option${active ? ' active' : ''}`
    button.setAttribute('role', 'menuitemradio')
    button.setAttribute('aria-checked', String(active))
    const swatch = document.createElement('span')
    swatch.className = 'theme-swatch'
    swatch.style.setProperty('--swatch-bg', theme.bg)
    swatch.style.setProperty('--swatch-accent', theme.accent)
    const text = document.createElement('span')
    text.className = 'theme-option-text'
    const name = document.createElement('span')
    name.className = 'theme-option-name'
    name.textContent = theme.label
    const desc = document.createElement('span')
    desc.className = 'theme-option-desc'
    desc.textContent = theme.desc
    text.append(name, desc)
    const check = document.createElement('span')
    check.className = 'theme-option-check'
    check.textContent = active ? '✓' : ''
    button.append(swatch, text, check)
    button.addEventListener('click', () => {
      applyTheme(theme.id)
      toggleThemeMenu(false)
      toast(`主题：${theme.label}`, 'info')
    })
    menu.appendChild(button)
  }
}

const PROVIDER_LABELS = {
  deepseek: 'DeepSeek',
  openai: 'OpenAI',
  openrouter: 'OpenRouter',
  ollama: 'Ollama（本地）',
  lmstudio: 'LM Studio（本地）',
  vllm: 'vLLM',
  custom: '自定义 OpenAI 兼容端点',
  mock: '离线 mock',
}

const PROVIDER_DEFAULTS = {
  deepseek: 'https://api.deepseek.com',
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  ollama: 'http://127.0.0.1:11434/v1',
  lmstudio: 'http://127.0.0.1:1234/v1',
  vllm: 'http://127.0.0.1:8000/v1',
}

const WEB_SEARCH_PROVIDER_DEFAULTS = {
  'deepseek-search-api': {
    label: 'DeepSeek Search API',
    baseUrl: 'https://api.deepseek.com/v1/tools',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  },
  tavily: {
    label: 'Tavily',
    baseUrl: 'https://api.tavily.com',
    apiKeyEnv: 'TAVILY_API_KEY',
  },
}

async function showSettings() {
  const dialog = el('settings-dialog')
  const content = el('settings-content')
  const saveButton = el('settings-save')
  saveButton.disabled = true
  content.replaceChildren()
  const loading = document.createElement('p')
  loading.className = 'muted'
  loading.textContent = '加载中…'
  content.appendChild(loading)
  dialog.showModal()

  try {
    const config = await api('/api/config')
    state.config = config
    content.replaceChildren()
    content.appendChild(settingsThemeSection())

    const providerSelect = settingsSelect(
      'settings-provider',
      Object.entries(PROVIDER_LABELS),
      config.provider,
      () => {
        const provider = el('settings-provider').value
        const baseUrl = PROVIDER_DEFAULTS[provider]
        if (baseUrl !== undefined) el('settings-base-url').value = baseUrl
        if (provider === 'mock') el('settings-base-url').value = ''
      },
    )
    content.appendChild(
      settingsGroup('模型与端点', [
        ['Provider', providerSelect],
        ['模型', settingsInput('settings-model', config.model, '例如 deepseek-chat')],
        ['端点', settingsInput('settings-base-url', config.baseUrl, 'https://api.deepseek.com')],
      ]),
    )
    content.appendChild(
      settingsGroup('工作区与权限', [
        ['工作区', settingsInput('settings-workspace', config.workspace, 'D:\\your-project')],
        [
          '沙箱权限',
          settingsSelect(
            'settings-sandbox',
            [
              ['read-only', '仅可查看（read-only）'],
              ['workspace-write', '工作区修改（workspace-write）'],
              ['danger-full-access', '完全权限（danger-full-access）'],
            ],
            config.sandbox,
          ),
        ],
        [
          '审批模式',
          settingsSelect(
            'settings-approval',
            [
              ['auto', '自动（按策略询问）'],
              ['strict', '严格（变更前询问）'],
              ['off', '关闭（需要审批的调用直接拒绝）'],
            ],
            config.approval,
          ),
        ],
      ]),
    )
    content.appendChild(
      settingsGroup('运行限制', [
        ['单轮最大步数', settingsInput('settings-max-steps', String(config.maxSteps), '例如 200')],
      ]),
    )
    content.appendChild(settingsWebSearchSection(config))
    content.appendChild(settingsApiKeySection(config))
    content.appendChild(
      settingsNote(
        `配置文件：${config.configFile ?? '（未指定）'}。保存后设置立即生效，页面会自动刷新；旧工作区的会话仍保留在原位置。`,
      ),
    )
    saveButton.disabled = false
  } catch (error) {
    content.replaceChildren()
    const message = document.createElement('p')
    message.className = 'muted'
    message.textContent = `加载失败：${error.message}`
    content.appendChild(message)
  }
}

function settingsWebSearchSection(config) {
  const search = config.web?.search ?? {}
  const provider = search.provider ?? 'deepseek-search-api'
  const providerSelect = settingsSelect(
    'settings-web-search-provider',
    Object.entries(WEB_SEARCH_PROVIDER_DEFAULTS).map(([value, meta]) => [value, meta.label]),
    provider,
    () => {
      const next = WEB_SEARCH_PROVIDER_DEFAULTS[el('settings-web-search-provider').value]
      if (next === undefined) return
      el('settings-web-search-base-url').value = next.baseUrl
      el('settings-web-search-api-key-env').value = next.apiKeyEnv
    },
  )
  const section = settingsGroup('Web 搜索', [
    [
      '启用',
      settingsSelect(
        'settings-web-search-enabled',
        [['true', '启用'], ['false', '关闭']],
        String(search.enabled !== false),
      ),
    ],
    ['Provider', providerSelect],
    ['Search API base URL', settingsInput('settings-web-search-base-url', search.baseUrl ?? '', 'https://api.deepseek.com/v1/tools')],
    ['API key env', settingsInput('settings-web-search-api-key-env', search.apiKeyEnv ?? '', 'DEEPSEEK_API_KEY')],
    ['最大结果数', settingsInput('settings-web-search-count', String(search.count ?? 8), '例如 8')],
    ['最大 query 数', settingsInput('settings-web-search-max-queries', String(search.maxQueries ?? 5), '1-10')],
    ['每秒请求数', settingsInput('settings-web-search-rps', String(search.requestsPerSecond ?? 5), '例如 5')],
  ])
  section.appendChild(
    settingsNote(
      config.webSearchReady
        ? '搜索已就绪。API key 通过上方的环境变量名提供，不会在界面中保存。'
        : `搜索未就绪：请设置环境变量 ${search.apiKeyEnv ?? 'DEEPSEEK_API_KEY'} 后重新加载应用。`,
    ),
  )
  return section
}

function settingsGroup(title, rows) {
  const section = document.createElement('section')
  section.className = 'caps-section'
  const heading = document.createElement('h3')
  heading.textContent = title
  section.appendChild(heading)
  for (const [labelText, control] of rows) {
    const field = document.createElement('div')
    field.className = 'settings-field'
    const label = document.createElement('label')
    label.textContent = labelText
    if (control.id) label.htmlFor = control.id
    field.append(label, control)
    section.appendChild(field)
  }
  return section
}

function settingsInput(id, value, placeholder = '') {
  const input = document.createElement('input')
  input.id = id
  input.className = 'settings-input'
  input.type = 'text'
  input.autocomplete = 'off'
  input.value = value ?? ''
  input.placeholder = placeholder
  return input
}

function settingsSelect(id, options, value, onChange) {
  const select = document.createElement('select')
  select.id = id
  select.className = 'settings-select'
  for (const [optionValue, label] of options) {
    const option = document.createElement('option')
    option.value = optionValue
    option.textContent = label
    select.appendChild(option)
  }
  select.value = value
  if (onChange !== undefined) select.addEventListener('change', onChange)
  return select
}

function settingsApiKeySection(config) {
  const section = document.createElement('section')
  section.className = 'caps-section'
  const heading = document.createElement('h3')
  heading.textContent = 'API key'
  section.appendChild(heading)
  const field = document.createElement('div')
  field.className = 'settings-field'
  const label = document.createElement('label')
  label.htmlFor = 'settings-api-key'
  label.textContent = 'API key'
  const input = document.createElement('input')
  input.id = 'settings-api-key'
  input.className = 'settings-input'
  input.type = 'password'
  input.autocomplete = 'off'
  input.placeholder = config.apiKeySet
    ? `已配置（${config.apiKeyMasked}），留空保持不变`
    : '输入 API key'
  field.append(label, input)
  section.appendChild(field)
  section.appendChild(
    settingsNote(
      `保存后会写入用户级凭据文件；环境变量 ${config.apiKeyEnv} 仍然优先于已保存的凭据。`,
    ),
  )
  return section
}

function settingsNote(text) {
  const note = document.createElement('p')
  note.className = 'settings-note'
  note.textContent = text
  return note
}

function settingsThemeSection() {
  const section = document.createElement('section')
  section.className = 'caps-section'
  const heading = document.createElement('h3')
  heading.textContent = '外观'
  const row = document.createElement('div')
  row.className = 'settings-row'
  const label = document.createElement('label')
  label.htmlFor = 'settings-theme'
  label.textContent = '主题'
  const select = document.createElement('select')
  select.id = 'settings-theme'
  select.className = 'settings-select'
  for (const theme of THEMES) {
    const option = document.createElement('option')
    option.value = theme.id
    option.textContent = theme.label
    select.appendChild(option)
  }
  select.value = state.themeMode
  select.addEventListener('change', () => applyTheme(select.value))
  row.append(label, select)
  section.append(heading, row)
  return section
}

async function saveSettings() {
  const button = el('settings-save')
  const provider = el('settings-provider').value
  const model = el('settings-model').value.trim()
  const baseUrl = el('settings-base-url').value.trim()
  const workspace = el('settings-workspace').value.trim()
  const sandbox = el('settings-sandbox').value
  const approval = el('settings-approval').value
  const maxSteps = Number(el('settings-max-steps').value.trim())
  const webSearch = {
    enabled: el('settings-web-search-enabled').value === 'true',
    provider: el('settings-web-search-provider').value,
    baseUrl: el('settings-web-search-base-url').value.trim(),
    apiKeyEnv: el('settings-web-search-api-key-env').value.trim(),
    count: Number(el('settings-web-search-count').value.trim()),
    maxQueries: Number(el('settings-web-search-max-queries').value.trim()),
    requestsPerSecond: Number(el('settings-web-search-rps').value.trim()),
  }
  if (model === '') {
    toast('模型不能为空', 'error')
    return
  }
  if (workspace === '') {
    toast('工作区不能为空', 'error')
    return
  }
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    toast('单轮最大步数必须是正整数', 'error')
    return
  }
  if (webSearch.baseUrl === '' || webSearch.apiKeyEnv === '') {
    toast('Web 搜索的 base URL 和 API key env 不能为空', 'error')
    return
  }
  for (const [label, value] of [
    ['最大结果数', webSearch.count],
    ['最大 query 数', webSearch.maxQueries],
    ['每秒请求数', webSearch.requestsPerSecond],
  ]) {
    if (!Number.isInteger(value) || value < 1) {
      toast(`${label}必须是正整数`, 'error')
      return
    }
  }
  if (webSearch.maxQueries > 10) {
    toast('最大 query 数最大为 10', 'error')
    return
  }
  const payload = { provider, model, baseUrl, workspace, sandbox, approval, maxSteps, webSearch }
  const apiKey = el('settings-api-key').value.trim()
  if (apiKey !== '') payload.apiKey = apiKey
  button.disabled = true
  try {
    await api('/api/settings', { method: 'POST', body: JSON.stringify(payload) })
    toast('设置已保存，正在刷新…', 'info')
    setTimeout(() => window.location.reload(), 400)
  } catch (error) {
    button.disabled = false
    toast(`保存失败：${error.message}`, 'error')
  }
}

/* ───────────────────────────── 能力面板 ───────────────────────────── */

async function showCapabilities() {
  const dialog = el('caps-dialog')
  const content = el('caps-content')
  content.replaceChildren()
  const loading = document.createElement('p')
  loading.className = 'muted'
  loading.textContent = '加载中…'
  content.appendChild(loading)
  dialog.showModal()
  try {
    const caps = await api('/api/capabilities')
    content.replaceChildren()
    content.appendChild(capsSection('运行环境', [
      ['模型', `${caps.provider}:${caps.model}`],
      ['端点', caps.baseUrl],
      ['工作区', caps.workspace],
      ['沙箱', caps.sandbox],
      ['审批', caps.approval],
      ['版本', `v${caps.version}`],
    ]))
    content.appendChild(capsSection('参数', [
    [
      '压缩',
      caps.compaction.enabled
        ? `${caps.compaction.contextWindowTokens ?? caps.compaction.maxContextTokens} token 窗口 / 保留 ${caps.compaction.keepTail}${caps.compaction.pruneToolResults ? ' / 先裁剪工具结果' : ''}`
        : '关闭',
    ],
      ['多智能体', caps.multiAgent.enabled ? `${caps.multiAgent.maxConcurrent} 并发 / 深度 ${caps.multiAgent.maxDepth}` : '关闭'],
      ['记忆', caps.memory.enabled ? `${caps.memory.docs} 片段 / ${caps.memory.terms} 词条` : '关闭'],
    ]))
    content.appendChild(capsList(`工具 · ${caps.tools.length}`, caps.tools.map((tool) => `${tool.name} · ${tool.source}${tool.origin ? `/${tool.origin}` : ''}`)))
    content.appendChild(capsList(`技能 · ${caps.skills.length}`, caps.skills.map((skill) => `${skill.name} — ${skill.description}`)))
    content.appendChild(capsList(`插件 · ${caps.plugins.length}`, caps.plugins.map((plugin) => plugin.name)))
    content.appendChild(capsList(`MCP · ${caps.mcp.length}`, caps.mcp.map((server) => `${server.name} · ${server.ok ? `${server.tools.length} 工具` : `失败：${server.error ?? ''}`}`)))
  } catch (error) {
    content.replaceChildren()
    const message = document.createElement('p')
    message.className = 'muted'
    message.textContent = `加载失败：${error.message}`
    content.appendChild(message)
  }
}

function capsSection(title, rows) {
  const section = document.createElement('section')
  section.className = 'caps-section'
  const heading = document.createElement('h3')
  heading.textContent = title
  section.appendChild(heading)
  const grid = document.createElement('dl')
  grid.className = 'caps-grid'
  for (const [key, value] of rows) {
    const dt = document.createElement('dt')
    dt.textContent = key
    const dd = document.createElement('dd')
    dd.textContent = value
    grid.append(dt, dd)
  }
  section.appendChild(grid)
  return section
}

function capsList(title, lines) {
  const section = document.createElement('section')
  section.className = 'caps-section'
  const heading = document.createElement('h3')
  heading.textContent = title
  section.appendChild(heading)
  if (lines.length === 0) {
    const empty = document.createElement('p')
    empty.className = 'muted'
    empty.textContent = '（无）'
    section.appendChild(empty)
    return section
  }
  const list = document.createElement('ul')
  list.className = 'caps-list'
  for (const line of lines) {
    const item = document.createElement('li')
    item.textContent = line
    list.appendChild(item)
  }
  section.appendChild(list)
  return section
}

/* ───────────────────────────── 工具函数 ───────────────────────────── */

function scrollToBottom() {
  transcript.scrollTop = transcript.scrollHeight
}

function toast(message, kind = 'info') {
  const node = document.createElement('div')
  node.className = `toast ${kind}`
  node.textContent = message
  el('toasts').appendChild(node)
  setTimeout(() => {
    node.classList.add('leaving')
    setTimeout(() => node.remove(), 250)
  }, 3200)
}

function showBanner(message) {
  const banner = el('banner')
  banner.textContent = message
  banner.classList.remove('hidden')
}

function hideBanner() {
  el('banner').classList.add('hidden')
}

function labelForSource(source) {
  switch (source) {
    case 'job-notice':
      return '后台通知'
    case 'compact-checkpoint':
      return '摘要'
    case 'goal-round':
      return '目标轮次'
    case 'runtime-context':
      return '运行时'
    case 'time-context':
      return '时间'
    case 'instructions-context':
      return '项目说明'
    case 'skills-context':
      return '技能'
    case 'finalization':
      return '步数收尾'
    case 'repeat-tool-reminder':
      return '重复调用提醒'
    default:
      return source
  }
}

function iconForTool(name) {
  if (name.startsWith('mcp__')) return '◈'
  if (name === 'run_cmd' || name === 'bg_task') return '▸'
  if (name === 'read_file' || name === 'list_dir' || name === 'glob' || name === 'grep') return '⌕'
  if (name === 'write_file' || name === 'edit_file') return '✎'
  if (name === 'subagent' || name === 'wait_agent' || name === 'workflow') return '⇄'
  if (name === 'todo_write') return '☑'
  if (name === 'web_fetch') return '⌁'
  return '⚙'
}

function compactArgs(args) {
  if (!args) return ''
  const flat = String(args).replace(/\s+/g, ' ').trim()
  return flat.length > 100 ? `${flat.slice(0, 100)}…` : flat
}

function toolArgumentDescription(args) {
  try {
    const parsed = JSON.parse(String(args))
    return parsed !== null && typeof parsed === 'object' && typeof parsed.description === 'string'
      ? parsed.description.trim()
      : ''
  } catch {
    return ''
  }
}

function truncate(text, limit) {
  const value = String(text ?? '')
  return value.length > limit ? `${value.slice(0, limit)}\n…（已截断 ${value.length - limit} 字符）` : value
}

function renderQuestionNav(items) {
  const nav = el('question-nav')
  nav.replaceChildren()
  const questions = items.filter((item) => item.kind === 'message' && item.role === 'user')
  if (questions.length === 0) {
    syncQuestionNavVisibility()
    return
  }
  for (const [index, item] of questions.entries()) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'question-nav-item'
    button.dataset.seq = String(item.seq)
    const number = document.createElement('span')
    number.className = 'question-nav-index'
    number.textContent = String(index + 1)
    const label = document.createElement('span')
    label.className = 'question-nav-label'
    const flat = item.text.replace(/\s+/g, ' ').trim()
    const imageCount = Array.isArray(item.images) ? item.images.length : 0
    label.textContent = flat !== '' ? flat : imageCount > 0 ? `[图片 ×${imageCount}]` : '（空消息）'
    button.title = `${index + 1}. ${label.textContent}`
    button.append(number, label)
    if (typeof item.durationMs === 'number') {
      const time = document.createElement('span')
      time.className = 'question-nav-time'
      time.textContent = formatDuration(item.durationMs)
      button.appendChild(time)
    }
    button.addEventListener('click', () => {
      const target = itemsEl.querySelector(`[data-seq="${item.seq}"]`)
      if (target !== null) target.scrollIntoView({ behavior: 'smooth', block: 'center' })
      state.questionNavOpen = false
      syncQuestionNavVisibility()
    })
    nav.appendChild(button)
  }
  syncQuestionNavVisibility()
  updateQuestionNavActive()
}

function syncQuestionNavVisibility() {
  const nav = el('question-nav')
  const toggle = el('question-nav-toggle')
  if (nav === null || toggle === null) return
  const visible = nav.childElementCount > 0 && state.tab === 'chat'
  toggle.classList.toggle('hidden', !visible)
  const open = visible && state.questionNavOpen
  toggle.setAttribute('aria-expanded', String(open))
  nav.classList.toggle('hidden', !open)
}

function updateQuestionNavActive() {
  const nav = el('question-nav')
  if (nav === null || nav.classList.contains('hidden')) return
  const buttons = [...nav.querySelectorAll('.question-nav-item')]
  if (buttons.length === 0) return
  const cutoff = transcript.getBoundingClientRect().top + 90
  let active = buttons[0]
  for (const button of buttons) {
    const node = itemsEl.querySelector(`[data-seq="${button.dataset.seq}"]`)
    if (node === null) continue
    if (node.getBoundingClientRect().top <= cutoff) active = button
  }
  for (const button of buttons) button.classList.toggle('active', button === active)
}

function startTimingTicker() {
  setInterval(updateLiveTimings, 500)
}

function updateLiveTimings() {
  for (const node of document.querySelectorAll('.message-timing.live[data-start]')) {
    const start = Number(node.dataset.start)
    if (Number.isFinite(start)) node.textContent = `已用时 ${formatDuration(Math.max(0, Date.now() - start))}`
  }
}

function formatMessageTiming(item, live = false) {
  if (typeof item.durationMs === 'number') return `本轮用时 ${formatDuration(item.durationMs)}`
  if (typeof item.startedAt === 'number') {
    return `${live ? '已用时' : '用时'} ${formatDuration(Math.max(0, Date.now() - item.startedAt))}`
  }
  return ''
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '0.0s'
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
  const totalSeconds = Math.floor(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`
}

function renderContext(context) {
  const chip = el('context-chip')
  if (context === undefined || context === null || !(Number(context.maxTokens) > 0)) {
    chip.classList.add('hidden')
    chip.textContent = ''
    chip.removeAttribute('title')
    return
  }
  chip.classList.remove('hidden')
  const percent = Number.isFinite(Number(context.percent)) ? Number(context.percent) : 0
  const label = percent >= 10 ? `${percent.toFixed(0)}%` : `${percent.toFixed(1)}%`
  chip.textContent = `上下文 ${label}`
  chip.title = `上下文已用 ${label}（${formatNumber(context.usedTokens)} / ${formatNumber(context.maxTokens)} tokens${context.estimated === true ? '，估算' : ''}）`
  chip.classList.toggle('warn', percent >= 80 && percent < 95)
  chip.classList.toggle('danger', percent >= 95)
}

function startPresenceHeartbeat() {
  const send = (leave = false) => {
    const body = JSON.stringify({ clientId: PRESENCE_CLIENT_ID, ...(leave ? { leave: true } : {}) })
    void fetch(withToken('/api/presence'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      keepalive: leave,
    }).catch(() => {})
  }
  send()
  setInterval(() => send(), 1000)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) send()
  })
  window.addEventListener('focus', () => send())
  window.addEventListener('pagehide', () => {
    const body = JSON.stringify({ clientId: PRESENCE_CLIENT_ID, leave: true })
    if (navigator.sendBeacon !== undefined) {
      navigator.sendBeacon(withToken('/api/presence'), new Blob([body], { type: 'application/json' }))
    } else {
      send(true)
    }
  })
}

function formatUsage(usage) {
  if (usage === undefined || usage === null) return ''
  const prefix = usage.estimated ? '≈' : ''
  const base = `${prefix}${formatNumber(usage.input)} in · ${prefix}${formatNumber(usage.output)} out`
  if (usage.cacheHitTokens === undefined) return base
  const total =
    usage.cacheMissTokens === undefined ? usage.input : usage.cacheHitTokens + usage.cacheMissTokens
  const rate = total > 0 ? (usage.cacheHitTokens / total) * 100 : 0
  return `${base} · 缓存命中 ${rate.toFixed(1)}%`
}

function formatNumber(value) {
  const number = Number(value ?? 0)
  if (number < 1000) return String(number)
  if (number < 1_000_000) return `${(number / 1000).toFixed(1)}k`
  return `${(number / 1_000_000).toFixed(1)}M`
}

function relativeTime(epochMs) {
  const delta = Date.now() - Number(epochMs)
  if (delta < 60_000) return '刚刚'
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`
  const date = new Date(Number(epochMs))
  return `${date.getMonth() + 1}/${date.getDate()}`
}
