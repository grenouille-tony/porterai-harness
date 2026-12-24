/**
 * PorterAI Harness · 最终回复指导（内置插件）
 *
 * 对应 DSH 的 deliverable-file-references 插件：该 section 不再由核心默认段落生成，
 * 而是通过插件 host.addPromptSection 贡献；以后可以像 DSH 一样按部署组合挂载/卸载。
 */

import { PROMPT_ORDERS } from '../core/prompt.js'
import type { PluginModule } from '../ext/registry.js'

export const FILE_REFERENCE_PROMPT = [
  '优先在最终回复中直接展示主要结果，并附上简要说明。',
  '- 回答中提及已存在的本地文件时，使用 Markdown 链接 `[文件名](<相对路径>)`；已知行号用 `[文件名](<相对路径#L24>)` 或 `[文件名](<相对路径#L24-L30>)`。',
  '- 路径优先使用相对当前工作目录；绝对路径按当前沙箱权限处理。文件不存在或只是计划创建的路径不要写成链接。',
  '- 只把实际验证过的结果说成已验证；未验证、未完成或存在风险的事项要明确标注。',
].join('\n')

export const deliverableFileReferencesPlugin: PluginModule = {
  name: 'deliverable-file-references',
  description: '最终回复与文件引用指导',
  apply(host) {
    host.addPromptSection({
      name: 'ui:deliverable-file-references',
      order: PROMPT_ORDERS.FILE_REFERENCES,
      text: FILE_REFERENCE_PROMPT,
    })
  },
}

export default deliverableFileReferencesPlugin
