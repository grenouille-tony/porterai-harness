/**
 * PorterAI Harness · Web UI
 *
 * 分层：SSE 只负责"有新事件/新 token/审批请求"，渲染数据永远来自 `/api/sessions/:id` 投影。
 * 这样投影逻辑只有服务端一份，客户端不会与 CLI 漂移。
 *
 * 安全：所有模型文本走 textContent / 自建 DOM（markdown.js 不用 innerHTML）。
 */

import { renderMarkdown } from './markdown.js'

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
  refreshTimer: null,
  pinned: true,
  config: null,
  themeMode: 'dark',
}

const THEME_KEY = 'porterai.theme'
const THEME_ORDER = ['dark', 'light']
const THEME_META = {
  dark: { icon: '☾', label: '深色' },
  light: { icon: '☀', label: '浅色' },
}

const el = (id) => document.getElementById(id)
const transcript = el('transcript')
const itemsEl = el('items')
const input = el('input')
const sendBtn = el('send')
const stopBtn = el('stop')
const liveEl = el('live')
const liveTextEl = el('live-text')
const liveReasoningEl = el('live-reasoning')
const liveReasoningTextEl = el('live-reasoning-text')

/* ───────────────────────────── 启动 ───────────────────────────── */

boot()

async function boot() {
  captureToken()
  initTheme()
  bindEvents()
  await Promise.all([loadConfig(), loadSessions()])
  const params = new URL(window.location.href).searchParams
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
  el('caps-btn-2').addEventListener('click', () => void showCapabilities())
  el('caps-close').addEventListener('click', () => el('caps-dialog').close())
  el('theme-toggle').addEventListener('click', () => cycleTheme())
  el('settings-btn').addEventListener('click', () => void showSettings())
  el('settings-close').addEventListener('click', () => el('settings-dialog').close())
  el('settings-save').addEventListener('click', () => void saveSettings())
  el('approval-allow').addEventListener('click', () => void resolveApproval(true))
  el('approval-deny').addEventListener('click', () => void resolveApproval(false))
  el('approval-dialog').addEventListener('cancel', (event) => {
    // Esc 不允许静默关闭：要么批准、要么拒绝，决定必须写进日志。
    event.preventDefault()
  })
  el('toggle-sidebar').addEventListener('click', () => el('sidebar').classList.toggle('open'))

  input.addEventListener('input', () => {
    autoResize()
    if (!state.running) sendBtn.disabled = input.value.trim() === ''
  })
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void send()
    }
  })

  transcript.addEventListener('scroll', () => {
    state.pinned = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 120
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
  localStorage.setItem('porterai.lastSession', id)
  el('sidebar').classList.remove('open')
  clearLive()
  await refresh({ forceScroll: true })
  connectStream(id)
  renderSessions()
  void loadPendingApprovals()
  input.focus()
}

/** 页面晚打开/刷新后，仍能看到等待中的审批（服务端保留 pending 列表）。 */
async function loadPendingApprovals() {
  try {
    const data = await api('/api/approvals')
    for (const request of data.approvals ?? []) {
      if (request.sessionId !== state.sessionId) continue
      enqueueApproval(request)
    }
  } catch {
    // 审批列表不是关键路径，失败时静默（SSE 仍会推送新请求）。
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
    if (shouldStick) scrollToBottom()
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
  el('counts').textContent = `${view.counts.nodes} 节点 · ${view.counts.messages} 消息 · ${view.counts.toolCalls} 工具调用`
  el('turn-info').textContent =
    view.status.state === 'running'
      ? `运行中 · turn ${view.status.turn ?? '-'} · step ${view.status.step ?? '-'}`
      : view.status.endedWith === undefined
        ? '待命'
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
  for (const item of view.items) itemsEl.appendChild(renderItem(item))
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
    sendBtn.disabled = input.value.trim() === ''
    stopBtn.classList.add('hidden')
    input.placeholder = '描述任务，Enter 发送，Shift+Enter 换行'
  }
  if (state.running && state.liveEl === null) {
    // 等待/工具阶段：显示一个"思考中"占位。
    showLive()
    liveTextEl.replaceChildren(thinkingNode())
  }
}

function renderItem(item) {
  if (item.kind === 'message') {
    const node = document.createElement('article')
    node.className = `message ${item.role}`
    if (item.reasoning !== undefined && item.reasoning !== '') {
      const details = document.createElement('details')
      details.className = 'reasoning'
      details.open = true
      const summary = document.createElement('summary')
      summary.textContent = '思考过程'
      const reasoning = document.createElement('div')
      reasoning.className = 'reasoning-text markdown'
      reasoning.appendChild(renderMarkdown(item.reasoning))
      details.append(summary, reasoning)
      node.appendChild(details)
    }
    const body = document.createElement('div')
    body.className = 'markdown'
    body.appendChild(renderMarkdown(item.text))
    node.appendChild(body)
    node.dataset.seq = String(item.seq)
    return node
  }
  if (item.kind === 'tool') return renderTool(item)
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
  args.textContent = compactArgs(item.args)

  summary.append(icon, name, meta, args)
  details.appendChild(summary)

  const body = document.createElement('div')
  body.className = 'tool-body'
  const argsBlock = section('参数', item.args || '（无）')
  const resultBlock = section('结果', item.result || '（无输出）')
  body.append(argsBlock, resultBlock)
  details.appendChild(body)
  return details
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
    const button = document.createElement('button')
    button.type = 'button'
    button.className = `session-item${session.id === state.sessionId ? ' active' : ''}`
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
    container.appendChild(button)
  }
}

function updateStatusChips() {
  const chip = el('status-chip')
  const status = state.view?.status
  if (state.running) {
    chip.textContent = status?.turn === undefined ? '运行中' : `运行中 · turn ${status.turn}`
    chip.className = 'chip running'
  } else if (status?.state === 'ended') {
    chip.textContent = status.endedWith === 'error' ? '出错' : '已完成'
    chip.className = `chip ${status.endedWith === 'error' ? 'error' : 'done'}`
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
      liveReasoningTextEl.replaceChildren(renderMarkdown(state.liveReasoning))
    }
    liveTextEl.replaceChildren(renderMarkdown(state.liveText))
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
  if (text === '' || state.running) return
  // 空工作区第一次发消息时，先建会话再发，避免用户必须先点“新会话”。
  if (state.sessionId === '') {
    const id = await createSession()
    if (id === null) return
  }
  input.value = ''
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
      body: JSON.stringify({ text }),
    })
    scheduleRefresh()
  } catch (error) {
    state.running = false
    clearLive()
    updateStatusChips()
    toast(error.message, 'error')
  }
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

/* ───────────────────────────── 主题与运行设置 ───────────────────────────── */

function initTheme() {
  let stored = 'dark'
  try {
    const value = localStorage.getItem(THEME_KEY)
    if (value === 'light' || value === 'dark') stored = value
  } catch {
    // localStorage 不可用时只影响记忆，不影响本次主题
  }
  applyTheme(stored, { persist: false })
}

function applyTheme(mode, { persist = true } = {}) {
  const next = mode === 'light' ? 'light' : 'dark'
  state.themeMode = next
  if (persist) {
    try {
      localStorage.setItem(THEME_KEY, next)
    } catch {
      // 忽略：主题仍会在本次页面生效
    }
  }
  const dark = next === 'dark'
  document.documentElement.dataset.theme = dark ? 'dark' : 'light'
  document.documentElement.dataset.themeMode = next

  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta !== null) meta.setAttribute('content', dark ? '#0a0c11' : '#f6f7f9')

  const button = el('theme-toggle')
  if (button !== null) {
    const info = THEME_META[next]
    button.textContent = info.icon
    button.title = `主题：${info.label}（点击切换）`
    button.setAttribute('aria-label', `主题：${info.label}`)
  }
  const select = el('settings-theme')
  if (select !== null) select.value = next
}

function cycleTheme() {
  const index = THEME_ORDER.indexOf(state.themeMode)
  applyTheme(THEME_ORDER[(index + 1) % THEME_ORDER.length])
  toast(`主题：${THEME_META[state.themeMode].label}`, 'info')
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
  for (const [value, text] of [
    ['light', '浅色'],
    ['dark', '深色'],
  ]) {
    const option = document.createElement('option')
    option.value = value
    option.textContent = text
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
  if (model === '') {
    toast('模型不能为空', 'error')
    return
  }
  if (workspace === '') {
    toast('工作区不能为空', 'error')
    return
  }
  const payload = { provider, model, baseUrl, workspace, sandbox, approval }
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
      ['压缩', caps.compaction.enabled ? `${caps.compaction.maxContextTokens} token 阈值 / 保留 ${caps.compaction.keepTail}` : '关闭'],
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

function truncate(text, limit) {
  const value = String(text ?? '')
  return value.length > limit ? `${value.slice(0, limit)}\n…（已截断 ${value.length - limit} 字符）` : value
}

function formatUsage(usage) {
  if (usage === undefined || usage === null) return ''
  const prefix = usage.estimated ? '≈' : ''
  return `${prefix}${formatNumber(usage.input)} in · ${prefix}${formatNumber(usage.output)} out`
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
