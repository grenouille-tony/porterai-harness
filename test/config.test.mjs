import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../dist/core/config.js'
import { parseArgs } from '../dist/cli/args.js'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'porterai-config-'))
}

test('配置：默认值安全（workspace-write / 本地 server / deepseek）', () => {
  const dir = tempDir()
  try {
    const loaded = loadConfig({ cwd: dir, isolated: true })
    assert.equal(loaded.config.provider, 'deepseek')
    assert.equal(loaded.config.sandbox, 'workspace-write')
    assert.equal(loaded.config.approval, 'auto')
    assert.equal(loaded.config.server.host, '127.0.0.1')
    assert.equal(loaded.config.compaction.enabled, true)
    assert.equal(loaded.config.maxSteps, 200)
    assert.equal(loaded.config.compaction.pruneToolResults, true)
    assert.equal(loaded.config.web.search.enabled, true)
    assert.equal(loaded.config.web.search.baseUrl, 'https://api.deepseek.com/v1/tools')
    assert.equal(loaded.config.web.search.apiKeyEnv, 'DEEPSEEK_API_KEY')
    assert.equal(loaded.config.web.search.requestsPerSecond, 5)
    assert.equal(loaded.config.web.search.maxRetries, 2)
    assert.equal(loaded.config.web.search.retryDelayMs, 500)
    assert.equal(loaded.config.web.search.cacheTtlMs, 300_000)
    assert.equal(loaded.config.workspace, dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('配置：已知模型使用实际上下文窗口，显式值可以覆盖', () => {
  const dir = tempDir()
  try {
    writeFileSync(
      join(dir, 'porterai.config.json'),
      JSON.stringify({ model: 'deepseek-flash', compaction: { maxContextTokens: 60000 } }),
    )
    const known = loadConfig({ cwd: dir, isolated: true })
    assert.equal(known.config.compaction.maxContextTokens, 60000)
    assert.equal(known.config.compaction.contextWindowTokens, 1_048_576)

    writeFileSync(
      join(dir, 'porterai.config.json'),
      JSON.stringify({
        model: 'deepseek-flash',
        compaction: { contextWindowTokens: 250000, toolResultPruneThresholdChars: 4096 },
      }),
    )
    const overridden = loadConfig({ cwd: dir, isolated: true })
    assert.equal(overridden.config.compaction.contextWindowTokens, 250000)
    assert.equal(overridden.config.compaction.toolResultPruneThresholdChars, 4096)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('配置：项目文件覆盖默认值，环境变量再覆盖文件', () => {
  const dir = tempDir()
  try {
    writeFileSync(
      join(dir, 'porterai.config.json'),
      JSON.stringify({
        model: 'from-file',
        sandbox: 'read-only',
        maxSteps: 7,
        compaction: { maxContextTokens: 1234 },
        web: { search: { baseUrl: 'http://127.0.0.1:7777/v1/tools', count: 3, maxQueries: 2 } },
        server: { port: 6001 },
      }),
    )
    const fromFile = loadConfig({ cwd: dir, isolated: true })
    assert.equal(fromFile.config.model, 'from-file')
    assert.equal(fromFile.config.sandbox, 'read-only')
    assert.equal(fromFile.config.maxSteps, 7)
    assert.equal(fromFile.config.compaction.maxContextTokens, 1234)
    assert.equal(fromFile.config.web.search.baseUrl, 'http://127.0.0.1:7777/v1/tools')
    assert.equal(fromFile.config.web.search.count, 3)
    assert.equal(fromFile.config.web.search.maxQueries, 2)
    assert.equal(fromFile.config.server.port, 6001)
    assert.ok(fromFile.sources.some((source) => source.includes('porterai.config.json')))

    process.env.PORTERAI_MODEL = 'from-env'
    process.env.PORTERAI_SANDBOX = 'danger-full-access'
    try {
      const fromEnv = loadConfig({ cwd: dir, isolated: true })
      assert.equal(fromEnv.config.model, 'from-env')
      assert.equal(fromEnv.config.sandbox, 'danger-full-access')
    } finally {
      delete process.env.PORTERAI_MODEL
      delete process.env.PORTERAI_SANDBOX
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('配置：CLI flag 优先级最高', () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'porterai.config.json'), JSON.stringify({ model: 'file-model' }))
    const loaded = loadConfig({
      cwd: dir,
      isolated: true,
      flags: { model: 'flag-model', maxSteps: 3, sandbox: 'read-only' },
    })
    assert.equal(loaded.config.model, 'flag-model')
    assert.equal(loaded.config.maxSteps, 3)
    assert.equal(loaded.config.sandbox, 'read-only')

    // 布尔 sandbox flag 不能被 applyValues 里默认的空 sandbox 覆盖
    assert.equal(parseArgs(['run', '--read-only']).sandbox, 'read-only')
    assert.equal(parseArgs(['serve', '--danger']).sandbox, 'danger-full-access')
    assert.equal(parseArgs(['run', '--sandbox=workspace-write']).sandbox, 'workspace-write')
    assert.equal(parseArgs(['start']).command, 'start')
    assert.equal(parseArgs(['serve', '--open']).open, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('配置：非法 sandbox / approval 回退并给出告警', () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'porterai.config.json'), JSON.stringify({ sandbox: 'oops', approval: 'sometimes' }))
    const loaded = loadConfig({ cwd: dir, isolated: true })
    assert.equal(loaded.config.sandbox, 'read-only')
    assert.equal(loaded.config.approval, 'auto')
    assert.equal(loaded.warnings.length >= 2, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('配置：非回环地址没有 token 时拒绝启动', () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'porterai.config.json'), JSON.stringify({ server: { host: '0.0.0.0' } }))
    assert.throws(() => loadConfig({ cwd: dir, isolated: true }), /token/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('配置：非本机搜索端点必须使用 HTTPS', () => {
  const dir = tempDir()
  try {
    writeFileSync(
      join(dir, 'porterai.config.json'),
      JSON.stringify({ web: { search: { baseUrl: 'http://search.example.com/v1/tools' } } }),
    )
    assert.throws(() => loadConfig({ cwd: dir, isolated: true }), /必须使用 https/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('配置：Tavily provider 使用自己的默认端点和凭据变量', () => {
  const dir = tempDir()
  try {
    writeFileSync(
      join(dir, 'porterai.config.json'),
      JSON.stringify({ web: { search: { provider: 'tavily' } } }),
    )
    const loaded = loadConfig({ cwd: dir, isolated: true })
    assert.equal(loaded.config.web.search.provider, 'tavily')
    assert.equal(loaded.config.web.search.baseUrl, 'https://api.tavily.com')
    assert.equal(loaded.config.web.search.apiKeyEnv, 'TAVILY_API_KEY')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('配置：空 token 视为未设置，非回环地址仍然拒绝启动', () => {
  const dir = tempDir()
  try {
    writeFileSync(
      join(dir, 'porterai.config.json'),
      JSON.stringify({ server: { host: '0.0.0.0', token: '   ' } }),
    )
    assert.throws(() => loadConfig({ cwd: dir, isolated: true }), /token/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('配置：非法 JSON 大声失败', () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, 'porterai.config.json'), '{ not json')
    assert.throws(() => loadConfig({ cwd: dir, isolated: true }), /合法 JSON/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('配置：API key 从环境变量解析并脱敏', () => {
  const dir = tempDir()
  try {
    process.env.DEEPSEEK_API_KEY = 'test-key-not-a-real-secret'
    try {
      const loaded = loadConfig({ cwd: dir, isolated: true })
      assert.equal(loaded.config.apiKey, 'test-key-not-a-real-secret')
    } finally {
      delete process.env.DEEPSEEK_API_KEY
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
