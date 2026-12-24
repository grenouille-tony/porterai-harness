/** 默认挂载的内置插件；与用户配置的 plugins 一起加载。 */
import type { PluginModule } from '../ext/registry.js'
import { deliverableFileReferencesPlugin } from './deliverable-file-references.js'

export const BUILTIN_PLUGINS: readonly PluginModule[] = [deliverableFileReferencesPlugin]
