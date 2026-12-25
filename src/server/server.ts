/**
 * PorterAI Harness · HTTP + SSE 服务
 *
 * 分层：**推事件、拉投影**。
 *   - SSE 只推"有新事件 / 有 token 增量 / 有审批请求"，消息很轻；
 *   - 客户端收到后再拉 `/api/sessions/:id` 的投影，渲染的唯一数据源。
 *
 * 这样投影逻辑只有一份（服务端），客户端不需要理解事件；换终端/桌面端，投影照样复用。
 *
 * 安全：
 *   - 默认只监听 127.0.0.1；
 *   - 绑定非回环地址必须配置 token（config.server.token / --token）；
 *   - API 需要 `Authorization: Bearer` 或 `?token=`（EventSource 不能设 header）；
 *   - CSP 禁止内联脚本，静态资源白名单，防止路径穿越。
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFileSync, existsSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:net'
import { PorterAI } from '../app.js'
import type { SessionRuntime } from '../runtime.js'
import { project } from '../core/projection.js'
import type { ImageMediaType, ImagePart, QuestionAnswer } from '../core/types.js'
import { projectTrajectory, type TrajectoryWindowOptions } from '../core/trajectory.js'
import { getRequestDetail } from '../core/requests.js'
import { describeError, HarnessError } from '../core/errors.js'
import { redact } from '../security/redact.js'
import { checkPath } from '../security/sandbox.js'
import { VERSION } from '../core/version.js'
import {
  WEB_SEARCH_PROVIDER_DEFAULTS,
  loadConfig,
  maskSecret,
  resolveApiKey,
  saveCredential,
  saveServerSettings,
  type HarnessConfig,
  type WebSearchProviderId,
} from '../core/config.js'
import { PROVIDERS } from '../llm/registry.js'
import { sniffImageMediaType } from '../tools/image.js'

export interface ServerOptions {
  host?: string
  port?: number
  token?: string
  /** 静态资源目录（默认包根 web/） */
  webDir?: string
  /** 空闲会话多久释放锁（毫秒，默认 15 分钟；0 = 不释放） */
  idleReleaseMs?: number
}

export interface ServerHandle {
  url: string
  host: string
  port: number
  /** 当前是否有浏览器页面在线（SSE 连接或最近心跳） */
  hasActiveClients(): boolean
  close(): Promise<void>
}

interface Client {
  res: ServerResponse
  sessionId: string
}

interface ManagedSession {
  runtime: SessionRuntime
  lastUsed: number
  timer?: NodeJS.Timeout
}

const MAX_BODY = 2 * 1024 * 1024
const MAX_MESSAGE_BODY = 32 * 1024 * 1024
const MAX_USER_IMAGES = 4
const MAX_USER_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_CONCURRENT_RUNS = 4
const TRAJECTORY_PAGE_SIZE = 50
const TRAJECTORY_MAX_PAGE_SIZE = 500

interface SettingsBody {
  provider?: string
  model?: string
  baseUrl?: string
  workspace?: string
  sandbox?: string
  approval?: string
  maxSteps?: number
  apiKey?: string
  webSearch?: {
    enabled?: boolean
    provider?: string
    baseUrl?: string
    apiKeyEnv?: string
    count?: number
    maxQueries?: number
    requestsPerSecond?: number
    timeoutMs?: number
    summaryMaxChars?: number
    maxRetries?: number
    retryDelayMs?: number
    cacheTtlMs?: number
  }
}

export async function startServer(app: PorterAI, options: ServerOptions = {}): Promise<ServerHandle> {
  const host = options.host ?? app.config.server.host
  const port = options.port ?? app.config.server.port
  const token = options.token ?? app.config.server.token
  const webDir = options.webDir ?? fileURLToPath(new URL('../../web/', import.meta.url))
  const idleReleaseMs = options.idleReleaseMs ?? 15 * 60_000
  const startedAt = Date.now()
  const clients = new Set<Client>()
  const sessions = new Map<string, ManagedSession>()
  const presence = new Map<string, number>()
  const PRESENCE_TTL_MS = 20_000
  const prunePresence = (now: number): void => {
    for (const [clientId, seenAt] of presence) {
      if (now - seenAt > PRESENCE_TTL_MS) presence.delete(clientId)
    }
  }
  const activeClientCount = (): number => {
    prunePresence(Date.now())
    return clients.size + presence.size
  }
  let activeRuns = 0
  let switching = false

  function bindApproval(target: PorterAI): void {
    target.approvalBroker.setChannel((request) => {
      // 子代理的审批也要能让当前 Web 页面看到，不能只广播给子会话自己的 SSE。
      broadcastAll('approval', request)
    })
    target.approvalBroker.onSettled = (request, decision) => {
      broadcastAll('approval-settled', {
        approvalId: request.id,
        approved: decision.approved,
        by: decision.by,
      })
    }
  }
  bindApproval(app)

  /** 提问通道与审批同形：广播到所有页面，等待任意一个页面提交回答。 */
  function bindQuestion(target: PorterAI): void {
    target.questionBroker.setChannel((request) => {
      broadcastAll('question', request)
    })
    target.questionBroker.onSettled = (request, outcome) => {
      broadcastAll('question-settled', {
        questionId: request.id,
        outcome: outcome.kind,
        by: outcome.by,
      })
    }
  }
  bindQuestion(app)

  function broadcast(sessionId: string, event: string, data: unknown): void {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const client of [...clients]) {
      if (client.sessionId !== sessionId) continue
      try {
        client.res.write(payload)
      } catch {
        clients.delete(client)
      }
    }
  }

  function broadcastAll(event: string, data: unknown): void {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const client of [...clients]) {
      try {
        client.res.write(payload)
      } catch {
        clients.delete(client)
      }
    }
  }

  async function getRuntime(id: string): Promise<SessionRuntime> {
    const existing = sessions.get(id)
    if (existing !== undefined) {
      existing.lastUsed = Date.now()
      return existing.runtime
    }
    if (!app.store.exists(id)) throw new HttpError(404, `会话不存在：${id}`)
    const runtime = await app.openSession(id)
    attach(runtime)
    return runtime
  }

  function attach(runtime: SessionRuntime): void {
    const managed: ManagedSession = { runtime, lastUsed: Date.now() }
    sessions.set(runtime.id, managed)
    runtime.session.onEvent((event) => {
      broadcast(runtime.id, 'session-event', { seq: event.seq, type: event.type, at: event.time })
    })
    scheduleIdleClose(managed)
  }

  function scheduleIdleClose(managed: ManagedSession): void {
    if (idleReleaseMs <= 0) return
    if (managed.timer !== undefined) clearTimeout(managed.timer)
    managed.timer = setTimeout(() => {
      if (managed.runtime.isRunning) {
        scheduleIdleClose(managed)
        return
      }
      void managed.runtime.close().then(() => {
        sessions.delete(managed.runtime.id)
        broadcast(managed.runtime.id, 'status', { state: 'idle', released: true })
      })
    }, idleReleaseMs)
    managed.timer.unref?.()
  }

  function view(runtime: SessionRuntime) {
    return project(runtime.session, {
      createdAt: runtime.file.header.createdAt,
      cwd: runtime.file.header.cwd,
      model: app.config.model,
      contextWindowTokens: app.config.compaction.contextWindowTokens ?? app.config.compaction.maxContextTokens,
    })
  }

  function writeProjectSettings(config: HarnessConfig): void {
    const target = config.configPath ?? join(config.workspace, 'porterai.config.json')
    let file: Record<string, unknown> = {}
    if (existsSync(target)) {
      try {
        const parsed = JSON.parse(readFileSync(target, 'utf8')) as unknown
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new Error('顶层必须是对象')
        }
        file = parsed as Record<string, unknown>
      } catch (error) {
        throw new HttpError(
          400,
          `无法更新配置文件 ${target}：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    Object.assign(file, {
      provider: config.provider,
      model: config.model,
      baseUrl: config.baseUrl,
      apiKeyEnv: config.apiKeyEnv,
      sandbox: config.sandbox,
      approval: config.approval,
      maxSteps: config.maxSteps,
      web: config.web,
    })
    writeFileSync(target, `${JSON.stringify(file, null, 2)}\n`, 'utf8')
  }

  function applyWebSearchSettings(config: HarnessConfig, input: SettingsBody['webSearch']): void {
    if (input === undefined) return
    const provider = String(input.provider ?? config.web.search.provider) as WebSearchProviderId
    if (provider !== 'deepseek-search-api' && provider !== 'tavily') {
      throw new HttpError(400, `未知 web.search.provider：${provider}`)
    }
    const providerDefaults = WEB_SEARCH_PROVIDER_DEFAULTS[provider]
    const providerChanged = provider !== config.web.search.provider
    const baseUrl = String(
      input.baseUrl ?? (providerChanged ? providerDefaults.baseUrl : config.web.search.baseUrl),
    )
      .trim()
      .replace(/\/+$/, '')
    let parsed: URL
    try {
      parsed = new URL(baseUrl)
    } catch {
      throw new HttpError(400, `web.search.baseUrl 不是合法 URL：${baseUrl}`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new HttpError(400, `web.search.baseUrl 只支持 http(s)：${baseUrl}`)
    }
    const isLoopback = ['localhost', '127.0.0.1', '::1', '[::1]'].includes(parsed.hostname.toLowerCase())
    if (parsed.protocol === 'http:' && !isLoopback) {
      throw new HttpError(400, `非本机 web.search.baseUrl 必须使用 https://：${baseUrl}`)
    }
    const apiKeyEnv = String(
      input.apiKeyEnv ?? (providerChanged ? providerDefaults.apiKeyEnv : config.web.search.apiKeyEnv),
    ).trim()
    if (apiKeyEnv === '') throw new HttpError(400, 'web.search.apiKeyEnv 不能为空')
    const number = (value: number | undefined, fallback: number, name: string): number => {
      if (value === undefined) return fallback
      if (!Number.isInteger(value) || value < 1) throw new HttpError(400, `${name} 必须是正整数`)
      return value
    }
    const maxQueries = number(input.maxQueries, config.web.search.maxQueries, 'web.search.maxQueries')
    if (maxQueries > 10) throw new HttpError(400, 'web.search.maxQueries 最大为 10')
    config.web = {
      search: {
        ...config.web.search,
        enabled: input.enabled ?? config.web.search.enabled,
        provider,
        baseUrl,
        apiKeyEnv,
        count: number(input.count, config.web.search.count, 'web.search.count'),
        maxQueries,
        requestsPerSecond: number(
          input.requestsPerSecond,
          config.web.search.requestsPerSecond,
          'web.search.requestsPerSecond',
        ),
        timeoutMs: number(input.timeoutMs, config.web.search.timeoutMs, 'web.search.timeoutMs'),
        summaryMaxChars: number(input.summaryMaxChars, config.web.search.summaryMaxChars, 'web.search.summaryMaxChars'),
        maxRetries: number(input.maxRetries, config.web.search.maxRetries, 'web.search.maxRetries'),
        retryDelayMs: number(input.retryDelayMs, config.web.search.retryDelayMs, 'web.search.retryDelayMs'),
        cacheTtlMs: number(input.cacheTtlMs, config.web.search.cacheTtlMs, 'web.search.cacheTtlMs'),
      },
    }
  }

  async function applySettings(body: SettingsBody): Promise<Record<string, unknown>> {
    if (switching) throw new HttpError(409, '设置正在切换，请稍后再试。')
    if (activeRuns > 0 || app.approvalBroker.pendingCount > 0 || app.questionBroker.pendingCount > 0) {
      throw new HttpError(409, '有会话正在运行或等待审批，请先停止或处理后再修改设置。')
    }

    const provider = String(body.provider ?? app.config.provider).trim().toLowerCase()
    if (PROVIDERS[provider] === undefined) throw new HttpError(400, `未知 provider：${provider}`)
    const model = String(body.model ?? app.config.model).trim()
    if (model === '') throw new HttpError(400, '模型不能为空')
    const workspaceInput = String(body.workspace ?? app.config.workspace).trim()
    if (workspaceInput === '') throw new HttpError(400, '工作区不能为空')
    const workspace = resolve(workspaceInput)
    if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
      throw new HttpError(400, `工作区不存在或不是目录：${workspace}`)
    }
    let baseUrl = String(
      body.baseUrl ?? (app.config.provider === 'mock' ? '' : app.adapterInfo.baseUrl),
    )
      .trim()
      .replace(/\/+$/, '')
    if (provider === 'mock' || baseUrl === 'offline') baseUrl = ''
    if (provider === 'custom' && baseUrl === '') {
      throw new HttpError(400, '自定义 provider 必须填写端点（http:// 或 https://）')
    }
    if (baseUrl !== '') {
      let parsed: URL
      try {
        parsed = new URL(baseUrl)
      } catch {
        throw new HttpError(400, `端点不是合法 URL：${baseUrl}`)
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new HttpError(400, `端点只支持 http:// 或 https://：${baseUrl}`)
      }
    }
    const sandbox = String(body.sandbox ?? app.config.sandbox).trim()
    if (sandbox !== 'read-only' && sandbox !== 'workspace-write' && sandbox !== 'danger-full-access') {
      throw new HttpError(400, `未知沙箱模式：${sandbox}`)
    }
    const approval = String(body.approval ?? app.config.approval).trim()
    if (approval !== 'auto' && approval !== 'strict' && approval !== 'off') {
      throw new HttpError(400, `未知审批模式：${approval}`)
    }
    const maxSteps = body.maxSteps === undefined ? app.config.maxSteps : Number(body.maxSteps)
    if (!Number.isInteger(maxSteps) || maxSteps < 1) {
      throw new HttpError(400, 'maxSteps 必须是正整数')
    }
    const apiKey =
      typeof body.apiKey === 'string' && body.apiKey.trim() !== '' ? body.apiKey.trim() : undefined

    switching = true
    let nextApp: PorterAI | undefined
    try {
      if (apiKey !== undefined) saveCredential(provider, apiKey)
      let loaded
      try {
        loaded = loadConfig({
          cwd: workspace,
          flags: {
            workspace,
            provider,
            model,
            baseUrl,
            sandbox,
            approval,
            maxSteps,
            toolTimeoutMs: app.config.toolTimeoutMs,
            stream: app.config.streaming,
          },
        })
      } catch (error) {
        throw new HttpError(400, `配置无效：${error instanceof Error ? error.message : String(error)}`)
      }
      const nextConfig = loaded.config
      const preset = PROVIDERS[provider]
      if (preset?.apiKeyEnv !== undefined) nextConfig.apiKeyEnv = preset.apiKeyEnv
      if (apiKey !== undefined) nextConfig.apiKey = apiKey
      else if (provider !== app.config.provider) {
        nextConfig.apiKey = resolveApiKey({
          provider: nextConfig.provider,
          apiKeyEnv: nextConfig.apiKeyEnv,
          apiKey: '',
        })
      }
      applyWebSearchSettings(nextConfig, body.webSearch)

      nextApp = await PorterAI.create(nextConfig)
      writeProjectSettings(nextConfig)
      saveServerSettings({ workspace })

      for (const managed of [...sessions.values()]) {
        if (managed.timer !== undefined) clearTimeout(managed.timer)
        await managed.runtime.close()
      }
      sessions.clear()
      for (const client of [...clients]) {
        try {
          client.res.end()
        } catch {
          // 客户端已断开
        }
      }
      clients.clear()
      await app.close()
      app = nextApp
      nextApp = undefined
      bindApproval(app)
      bindQuestion(app)

      return {
        ok: true,
        applied: true,
        workspace: app.config.workspace,
        provider: app.config.provider,
        model: app.config.model,
        baseUrl: app.config.provider === 'mock' ? '' : app.adapterInfo.baseUrl,
        sandbox: app.config.sandbox,
        approval: app.config.approval,
        maxSteps: app.config.maxSteps,
        apiKeyConfigured: app.config.apiKey !== '',
        apiKeyMasked: maskSecret(app.config.apiKey),
      }
    } catch (error) {
      if (nextApp !== undefined) await nextApp.close().catch(() => {})
      if (error instanceof HttpError) throw error
      if (error instanceof HarnessError) throw new HttpError(400, error.message)
      throw error
    } finally {
      switching = false
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
    try {
      if (req.method === 'GET' && !url.pathname.startsWith('/api/')) {
        serveStatic(url.pathname, res, webDir)
        return
      }
      if (url.pathname.startsWith('/api/') && !isAuthorized(req, url, token)) {
        sendJson(res, 401, { error: 'unauthorized', hint: '需要 Authorization: Bearer <token> 或 ?token=' })
        return
      }

      if (req.method === 'GET' && url.pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          version: VERSION,
          uptimeMs: Date.now() - startedAt,
          sessions: sessions.size,
          activeRuns,
          pendingApprovals: app.approvalBroker.pendingCount,
          pendingQuestions: app.questionBroker.pendingCount,
          host,
          port,
        })
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/presence') {
        const body = await readJson<{ clientId?: string; leave?: boolean }>(req)
        const clientId = typeof body.clientId === 'string' ? body.clientId.trim().slice(0, 128) : ''
        if (clientId === '') throw new HttpError(400, 'clientId 不能为空')
        if (body.leave === true) presence.delete(clientId)
        else presence.set(clientId, Date.now())
        sendJson(res, 200, { ok: true, clients: activeClientCount() })
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/config') {
        sendJson(res, 200, {
          version: VERSION,
          workspace: app.config.workspace,
          sandbox: app.config.sandbox,
          approval: app.config.approval,
          provider: app.config.provider,
          model: app.config.model,
          baseUrl: app.config.provider === 'mock' ? '' : app.adapterInfo.baseUrl,
          streaming: app.config.streaming,
          maxSteps: app.config.maxSteps,
          compaction: app.config.compaction,
          web: app.config.web,
          webSearchReady: app.webSearch !== undefined,
          multiAgent: app.config.multiAgent,
          apiKeySet: app.config.apiKey !== '',
          apiKeyMasked: maskSecret(app.config.apiKey),
          apiKeyEnv: app.config.apiKeyEnv,
          configFile: app.config.configPath ?? join(app.config.workspace, 'porterai.config.json'),
          plugins: app.plugins.map((plugin) => plugin.name),
          skills: app.skills.map((skill) => skill.name),
          mcp: app.mcp.map((connection) => ({ name: connection.serverName, tools: connection.tools.length })),
        })
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/file') {
        const requested = (url.searchParams.get('path') ?? '').trim()
        if (requested === '') throw new HttpError(400, 'path 不能为空')
        const verdict = checkPath(app.config.sandbox, app.config.workspace, requested, false)
        if (!verdict.ok || verdict.abs === undefined) throw new HttpError(403, verdict.reason ?? '路径不可访问')
        const abs = verdict.abs
        if (!existsSync(abs)) throw new HttpError(404, `文件不存在：${requested}`)
        const info = statSync(abs)
        if (!info.isFile()) throw new HttpError(400, `不是普通文件：${requested}`)
        if (info.size > 512 * 1024) throw new HttpError(413, '文件过大，无法在 Web 中预览')
        const content = readFileSync(abs, 'utf8')
        if (content.includes('\0')) throw new HttpError(415, '暂不支持预览二进制文件')
        const maxChars = 200_000
        const truncated = content.length > maxChars
        sendJson(res, 200, {
          path: abs,
          content: truncated ? content.slice(0, maxChars) : content,
          truncated,
        })
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/settings') {
        const body = await readJson<SettingsBody>(req)
        const result = await applySettings(body)
        sendJson(res, 200, result)
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/capabilities') {
        sendJson(res, 200, app.capabilities())
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/approvals') {
        sendJson(res, 200, { approvals: app.approvalBroker.list() })
        return
      }
      if (req.method === 'POST' && url.pathname.startsWith('/api/approvals/')) {
        const id = url.pathname.slice('/api/approvals/'.length)
        const body = await readJson<{ approved?: boolean }>(req)
        if (typeof body.approved !== 'boolean') throw new HttpError(400, 'approved 必须是布尔值')
        const ok = app.approvalBroker.resolve(id, body.approved, 'web')
        sendJson(res, ok ? 200 : 404, { ok, approvalId: id })
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/questions') {
        sendJson(res, 200, { questions: app.questionBroker.list() })
        return
      }
      if (req.method === 'POST' && url.pathname.startsWith('/api/questions/')) {
        const id = url.pathname.slice('/api/questions/'.length)
        const body = await readJson<{ answers?: unknown }>(req)
        const answers = parseQuestionAnswers(body.answers)
        if (answers === undefined) throw new HttpError(400, 'answers 必须是 [{id, selected, custom?}]')
        const ok = app.questionBroker.resolve(id, answers, 'web')
        sendJson(res, ok ? 200 : 404, { ok, questionId: id })
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/sessions') {
        const includeSubagents = url.searchParams.get('all') === '1'
        sendJson(res, 200, { sessions: app.listSessions({ includeSubagents }) })
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/sessions') {
        if (switching) throw new HttpError(409, '设置正在切换，请稍后再试。')
        const runtime = await app.createSession({})
        attach(runtime)
        sendJson(res, 201, { id: runtime.id, session: view(runtime).session })
        return
      }

      const match = /^\/api\/sessions\/([^/]+)(\/.*)?$/.exec(url.pathname)
      if (match === null) {
        sendJson(res, 404, { error: 'not found' })
        return
      }
      const id = decodeURIComponent(match[1] ?? '')
      const suffix = match[2] ?? ''

      if (req.method === 'POST' && suffix === '/rename') {
        const body = await readJson<{ title?: unknown }>(req)
        if (typeof body.title !== 'string') throw new HttpError(400, 'title 必须是字符串')
        const title = body.title.trim().replace(/\s+/g, ' ')
        if (title.length > 120) throw new HttpError(400, '会话名称不能超过 120 个字符')
        const managed = sessions.get(id)
        if (managed !== undefined) {
          managed.lastUsed = Date.now()
          scheduleIdleClose(managed)
          managed.runtime.session.append('session/renamed', { title })
          sendJson(res, 200, { ok: true, id, title: managed.runtime.session.title() })
          return
        }
        if (!app.store.exists(id)) throw new HttpError(404, `会话不存在：${id}`)
        const opened = app.store.open(id)
        try {
          opened.session.append('session/renamed', { title })
          sendJson(res, 200, { ok: true, id, title: opened.session.title() })
        } finally {
          opened.file.close()
        }
        return
      }

      if (req.method === 'GET' && suffix === '') {
        const runtime = await getRuntime(id)
        sendJson(res, 200, view(runtime))
        return
      }
      if (req.method === 'GET' && suffix === '/trajectory') {
        const runtime = await getRuntime(id)
        sendJson(res, 200, projectTrajectory(runtime.session, parseTrajectoryWindow(url.searchParams)))
        return
      }
      if (req.method === 'GET' && suffix.startsWith('/requests/')) {
        const runtime = await getRuntime(id)
        const requestId = decodeURIComponent(suffix.slice('/requests/'.length))
        const detail = getRequestDetail(runtime.session, requestId)
        if (detail === undefined) throw new HttpError(404, `请求不存在：${requestId}`)
        sendJson(res, 200, detail)
        return
      }
      if (req.method === 'GET' && suffix.startsWith('/changes/')) {
        const runtime = await getRuntime(id)
        const [rawTurn, rawIndex] = suffix.slice('/changes/'.length).split('/')
        const turn = Number(rawTurn)
        const index = Number(rawIndex)
        if (!Number.isSafeInteger(turn) || turn < 1 || !Number.isSafeInteger(index) || index < 0) {
          throw new HttpError(400, '改动对比参数不合法')
        }
        const detail = await app.workspaceChanges.diff(runtime.id, turn, index)
        if (detail === undefined) {
          throw new HttpError(404, '该轮文件对比已不可用（Host 重启或会话已释放）')
        }
        sendJson(res, 200, detail)
        return
      }
      if (req.method === 'GET' && suffix === '/events') {
        const runtime = await getRuntime(id)
        const limit = Math.min(5_000, Math.max(1, Number(url.searchParams.get('limit') ?? '500')))
        const events = runtime.session.events.slice(-limit).map((event) => ({
          seq: event.seq,
          type: event.type,
          time: event.time,
          data: redact(event.data),
          ...(event.surfaceOp === undefined ? {} : { surfaceOp: event.surfaceOp }),
        }))
        sendJson(res, 200, { sessionId: id, events })
        return
      }
      if (req.method === 'GET' && suffix === '/stream') {
        const runtime = await getRuntime(id)
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        })
        res.write(': connected\n\n')
        res.write(`event: status\ndata: ${JSON.stringify({ state: runtime.isRunning ? 'running' : 'idle' })}\n\n`)
        const client: Client = { res, sessionId: id }
        clients.add(client)
        const keepAlive = setInterval(() => res.write(': ping\n\n'), 20_000)
        keepAlive.unref?.()
        req.on('close', () => {
          clearInterval(keepAlive)
          clients.delete(client)
        })
        return
      }
      if (req.method === 'POST' && suffix === '/messages') {
        if (switching) throw new HttpError(409, '设置正在切换，请稍后再试。')
        const runtime = await getRuntime(id)
        const body = await readJson<{ text?: string; images?: unknown }>(req, MAX_MESSAGE_BODY)
        const text = typeof body.text === 'string' ? body.text.trim() : ''
        const images = parseUserImages(body.images)
        if (text === '' && images.length === 0) throw new HttpError(400, 'text 或图片不能为空')
        if (runtime.isRunning) throw new HttpError(409, '该会话正在运行，请先等待或取消。')
        if (activeRuns >= MAX_CONCURRENT_RUNS) throw new HttpError(429, '并发会话已达上限，请稍后重试。')
        const managed = sessions.get(id)
        if (managed !== undefined) {
          managed.lastUsed = Date.now()
          scheduleIdleClose(managed)
        }
        activeRuns += 1
        res.writeHead(202, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ accepted: true, sessionId: id }))

        void runtime
          .run(text, {
            images,
            hooks: {
              onAssistantDelta: (delta) => broadcast(id, 'delta', { delta }),
              onReasoningDelta: (delta) => broadcast(id, 'reasoning', { delta }),
              onStreamReset: () => broadcast(id, 'stream-reset', {}),
              onStep: (turn, step) => broadcast(id, 'status', { state: 'running', turn, step }),
              onToolCall: (call) => broadcast(id, 'tool', { phase: 'call', callId: call.id, name: call.name }),
              onToolResult: (call, outcome) =>
                broadcast(id, 'tool', {
                  phase: 'result',
                  callId: call.id,
                  name: call.name,
                  isError: outcome.isError,
                  durationMs: outcome.durationMs,
                }),
              onCompaction: (record) =>
                broadcast(id, 'compaction', { shadowed: record.shadowedSeqs.length, before: record.beforeTokens, after: record.afterTokens }),
            },
          })
          .then((result) => {
            broadcast(id, 'status', {
              state: 'ended',
              endedWith: result.ended.kind,
              usage: result.usage,
              answer: result.answer,
            })
            broadcast(id, 'session-event', { seq: -1, type: 'view/invalidated', at: Date.now() })
          })
          .catch((error: unknown) => {
            app.logger.error('turn failed', { sessionId: id, error: describeError(error) })
            broadcast(id, 'error', { message: describeError(error) })
            broadcast(id, 'status', { state: 'ended', endedWith: 'error' })
          })
          .finally(() => {
            activeRuns -= 1
          })
        return
      }
      if (req.method === 'POST' && suffix === '/cancel') {
        const runtime = await getRuntime(id)
        const cancelled = runtime.cancel()
        sendJson(res, 200, { cancelled })
        return
      }
      if (req.method === 'POST' && suffix === '/close') {
        const managed = sessions.get(id)
        if (managed !== undefined) {
          if (managed.timer !== undefined) clearTimeout(managed.timer)
          sessions.delete(id)
          await managed.runtime.close()
        }
        sendJson(res, 200, { closed: true })
        return
      }

      sendJson(res, 404, { error: 'not found' })
    } catch (error) {
      const status = httpStatusFor(error)
      if (status >= 500) app.logger.error('http error', { path: url.pathname, error: describeError(error) })
      sendJson(res, status, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address() as AddressInfo | null
  const actualPort = address?.port ?? port
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host
  const url = `http://${displayHost}:${actualPort}${token === undefined ? '' : `/?token=${encodeURIComponent(token)}`}`
  app.logger.info('server listening', { url: `http://${host}:${actualPort}`, auth: token !== undefined })

  return {
    url,
    host,
    port: actualPort,
    hasActiveClients: () => activeClientCount() > 0,
    close: async () => {
      for (const client of clients) client.res.end()
      clients.clear()
      presence.clear()
      for (const managed of sessions.values()) {
        if (managed.timer !== undefined) clearTimeout(managed.timer)
        await managed.runtime.close()
      }
      sessions.clear()
      await app.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function httpStatusFor(error: unknown): number {
  if (error instanceof HttpError) return error.status
  if (error instanceof HarnessError) {
    switch (error.code) {
      case 'SESSION_NOT_FOUND':
        return 404
      case 'SESSION_LOCKED':
      case 'SESSION_BUSY':
        return 409
      case 'CONFIG_INVALID':
        return 400
      default:
        return 500
    }
  }
  return 500
}

function isAuthorized(req: IncomingMessage, url: URL, token: string | undefined): boolean {
  if (token === undefined || token === '') return true
  const header = req.headers.authorization ?? ''
  if (header === `Bearer ${token}`) return true
  return url.searchParams.get('token') === token
}

/** 解析轨迹分页参数：默认只返回最新一页；`from` 用于刷新已加载区间，`before` 用于加载更早历史。 */
function parseTrajectoryWindow(params: URLSearchParams): TrajectoryWindowOptions {
  const parseSeq = (name: string): number | undefined => {
    const raw = params.get(name)
    if (raw === null || raw === '') return undefined
    const value = Number(raw)
    if (!Number.isSafeInteger(value) || value < 0) throw new HttpError(400, `${name} 必须是非负整数`)
    return value
  }
  const from = parseSeq('from')
  const before = parseSeq('before')
  if (from !== undefined && before !== undefined && from >= before) {
    throw new HttpError(400, 'from 必须小于 before')
  }
  const rawLimit = params.get('limit')
  if (rawLimit === null || rawLimit === '') {
    return {
      ...(from === undefined ? {} : { from }),
      ...(before === undefined ? {} : { before }),
      // 带 from 的请求会一次返回已加载区间；其余请求默认只取最新一页。
      ...(from === undefined ? { limit: TRAJECTORY_PAGE_SIZE } : {}),
    }
  }
  const limit = Number(rawLimit)
  if (!Number.isSafeInteger(limit) || limit < 1) throw new HttpError(400, 'limit 必须是正整数')
  return {
    ...(from === undefined ? {} : { from }),
    ...(before === undefined ? {} : { before }),
    limit: Math.min(TRAJECTORY_MAX_PAGE_SIZE, limit),
  }
}

/** 校验 Web 提交的回答：[{id, selected: string[], custom?}]。 */
function parseQuestionAnswers(raw: unknown): QuestionAnswer[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const answers: QuestionAnswer[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined
    const record = item as Record<string, unknown>
    if (typeof record.id !== 'string' || record.id.trim() === '') return undefined
    if (!Array.isArray(record.selected) || record.selected.some((value) => typeof value !== 'string')) {
      return undefined
    }
    if (record.custom !== undefined && typeof record.custom !== 'string') return undefined
    const custom = typeof record.custom === 'string' ? record.custom.trim() : ''
    answers.push({
      id: record.id,
      selected: record.selected as string[],
      ...(custom === '' ? {} : { custom }),
    })
  }
  return answers
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(body))
}

const USER_IMAGE_TYPES: ReadonlySet<string> = new Set<ImageMediaType>([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
])

/** 校验并规范化聊天消息里附带的图片；格式与 read_image 一致。 */
function parseUserImages(raw: unknown): ImagePart[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new HttpError(400, 'images 必须是数组')
  if (raw.length > MAX_USER_IMAGES) {
    throw new HttpError(400, `一次最多附带 ${MAX_USER_IMAGES} 张图片`)
  }
  const images: ImagePart[] = []
  for (const [index, item] of raw.entries()) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new HttpError(400, `images[${index}] 必须是对象`)
    }
    const entry = item as Record<string, unknown>
    const mediaType = entry.mediaType
    if (typeof mediaType !== 'string' || !USER_IMAGE_TYPES.has(mediaType)) {
      throw new HttpError(400, `images[${index}].mediaType 不受支持（仅支持 PNG/JPEG/WebP/GIF）`)
    }
    const dataBase64 = entry.dataBase64
    if (typeof dataBase64 !== 'string' || dataBase64 === '' || !/^[A-Za-z0-9+/]+={0,2}$/.test(dataBase64)) {
      throw new HttpError(400, `images[${index}].dataBase64 必须是合法 base64`)
    }
    const buffer = Buffer.from(dataBase64, 'base64')
    if (buffer.length === 0) throw new HttpError(400, `images[${index}] 是空图片`)
    if (buffer.length > MAX_USER_IMAGE_BYTES) {
      throw new HttpError(413, `images[${index}] 超过 ${MAX_USER_IMAGE_BYTES} 字节上限`)
    }
    const sniffed = sniffImageMediaType(buffer)
    if (sniffed === undefined) throw new HttpError(400, `images[${index}] 不是受支持的图片`)
    if (sniffed !== mediaType) throw new HttpError(400, `images[${index}] 的 mediaType 与图片内容不一致`)
    const name = typeof entry.name === 'string' && entry.name.trim() !== ''
      ? entry.name.trim().slice(0, 200)
      : undefined
    images.push({
      mediaType: sniffed,
      dataBase64,
      ...(name === undefined ? {} : { name }),
      bytes: buffer.length,
    })
  }
  return images
}

function readJson<T>(req: IncomingMessage, maxBytes = MAX_BODY): Promise<T> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.byteLength
      if (size > maxBytes) {
        reject(new HttpError(413, '请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (raw.trim() === '') {
        resolve({} as T)
        return
      }
      try {
        resolve(JSON.parse(raw) as T)
      } catch {
        reject(new HttpError(400, '请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

const STATIC_FILES: Record<string, string> = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/assets/app.js': 'app.js',
  '/assets/theme.js': 'theme.js',
  '/assets/styles.css': 'styles.css',
  '/assets/markdown.js': 'markdown.js',
  '/favicon.svg': 'favicon.svg',
  '/logo.svg': 'logo.svg',
}

function serveStatic(pathname: string, res: ServerResponse, webDir: string): void {
  const file = STATIC_FILES[pathname]
  if (file === undefined) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found')
    return
  }
  const full = join(webDir, file)
  if (!existsSync(full)) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end(`缺少前端文件：${full}`)
    return
  }
  const type =
    file.endsWith('.js')
      ? 'text/javascript; charset=utf-8'
      : file.endsWith('.css')
        ? 'text/css; charset=utf-8'
        : file.endsWith('.svg')
          ? 'image/svg+xml'
          : 'text/html; charset=utf-8'
  res.writeHead(200, {
    'content-type': type,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    'content-security-policy':
      "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
  })
  res.end(readFileSync(full))
}
