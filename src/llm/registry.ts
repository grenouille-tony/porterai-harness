/**
 * PorterAI Harness · 适配器解析
 *
 * 一个 OpenAI 兼容适配器 + 若干 provider 预设。这样"支持多模型"不是维护 N 份协议代码，
 * 而是维护一张 endpoint 表——这才是大多数团队真正需要的多模型能力。
 *
 * `--mock` / `provider: "mock"` 永远不碰网络。
 */

import { HarnessError } from '../core/errors.js'
import type { HarnessConfig } from '../core/config.js'
import type { LlmAdapter } from './adapter.js'
import { createMockAdapter } from './mock.js'
import { createOpenAiAdapter } from './openai.js'

interface ProviderPreset {
  /** 当用户没有显式改 baseUrl 时使用的端点 */
  baseUrl?: string
  apiKeyEnv?: string
  label: string
}

export const PROVIDERS: Readonly<Record<string, ProviderPreset>> = {
  deepseek: { baseUrl: 'https://api.deepseek.com', apiKeyEnv: 'DEEPSEEK_API_KEY', label: 'DeepSeek' },
  openai: { baseUrl: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY', label: 'OpenAI' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY', label: 'OpenRouter' },
  ollama: { baseUrl: 'http://127.0.0.1:11434/v1', label: 'Ollama（本地）' },
  lmstudio: { baseUrl: 'http://127.0.0.1:1234/v1', label: 'LM Studio（本地）' },
  vllm: { baseUrl: 'http://127.0.0.1:8000/v1', label: 'vLLM（本地）' },
  custom: { label: '自定义 OpenAI 兼容端点' },
  mock: { label: '离线 mock' },
}

export interface ResolvedAdapterInfo {
  adapter: LlmAdapter
  provider: string
  baseUrl: string
  model: string
}

/**
 * 解析 provider → 适配器。
 *
 * 关键取舍：如果用户把 provider 改成 openai/ollama，却忘了改 baseUrl，
 * 我们**不会**继续打 DeepSeek——而是落到该 provider 的默认端点，并在 capabilities 里显示真实端点。
 * 这比"悄悄用了错的端点"可诊断得多。
 */
export function createAdapter(config: HarnessConfig): ResolvedAdapterInfo {
  const provider = config.provider.toLowerCase()
  if (provider === 'mock' || provider === 'scripted') {
    return { adapter: createMockAdapter(), provider, baseUrl: 'offline', model: 'mock' }
  }
  const preset = PROVIDERS[provider]
  if (preset === undefined) {
    throw new HarnessError(
      'CONFIG_INVALID',
      `未知 provider "${config.provider}"。可用：${Object.keys(PROVIDERS).join(', ')}。`,
    )
  }
  const baseUrl = resolveBaseUrl(provider, config.baseUrl)
  const adapter = createOpenAiAdapter(
    {
      apiKey: config.apiKey,
      baseUrl,
      model: config.model,
      headers: config.headers,
      temperature: config.temperature,
      ...(config.maxOutputTokens === undefined ? {} : { maxOutputTokens: config.maxOutputTokens }),
      requestTimeoutMs: config.requestTimeoutMs,
      retries: config.retries,
      streaming: config.streaming,
    },
    provider,
  )
  return { adapter, provider, baseUrl, model: config.model }
}

/** DeepSeek 的默认 baseUrl 是历史默认值；切 provider 时替换成该 provider 的默认端点。 */
export function resolveBaseUrl(provider: string, configured: string): string {
  const preset = PROVIDERS[provider]
  const isUnsetOrDefault =
    configured === '' || configured === 'https://api.deepseek.com' || configured === 'https://api.deepseek.com/'
  if (isUnsetOrDefault && preset?.baseUrl !== undefined) return preset.baseUrl
  return configured.replace(/\/+$/, '')
}

export function describeProviders(): Array<{ id: string; label: string; baseUrl?: string; apiKeyEnv?: string }> {
  return Object.entries(PROVIDERS).map(([id, preset]) => ({
    id,
    label: preset.label,
    ...(preset.baseUrl === undefined ? {} : { baseUrl: preset.baseUrl }),
    ...(preset.apiKeyEnv === undefined ? {} : { apiKeyEnv: preset.apiKeyEnv }),
  }))
}
