/**
 * 主题初始化：在 CSS 之前执行，避免刷新时先闪一下默认主题。
 *
 * - 存储值：dark / light / forest / sand（默认 dark）
 */
;(() => {
  const THEMES = {
    dark: { mode: 'dark', color: '#0d1117' },
    light: { mode: 'light', color: '#f6f8fa' },
    forest: { mode: 'dark', color: '#0c1210' },
    sand: { mode: 'light', color: '#f7f3ec' },
  }
  try {
    const key = 'porterai.theme'
    const stored = localStorage.getItem(key) ?? 'dark'
    const id = Object.hasOwn(THEMES, stored) ? stored : 'dark'
    const theme = THEMES[id]
    document.documentElement.dataset.theme = theme.mode
    document.documentElement.dataset.themeId = id
    document.documentElement.dataset.themeMode = id
    const meta = document.querySelector('meta[name="theme-color"]')
    if (meta !== null) meta.setAttribute('content', theme.color)
  } catch {
    document.documentElement.dataset.theme = 'dark'
    document.documentElement.dataset.themeId = 'dark'
    document.documentElement.dataset.themeMode = 'dark'
  }
})()
