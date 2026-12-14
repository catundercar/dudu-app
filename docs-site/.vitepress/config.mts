import { defineConfig, type DefaultTheme } from 'vitepress'

const SITE = 'https://getdudu.app'
const REPO = 'https://github.com/catundercar/dudu-app'

// Search tokenizers. VitePress ships these functions to the browser as source text, so each
// must be self-contained (no outside references).
// Index time: Chinese has no spaces, so besides each word also index every CJK run from each
// character on (up to 12 characters), letting prefix search find words inside a run.
function tokenizeForIndex(text: string): string[] {
  const out: string[] = []
  for (const token of text.split(/[\n\r\p{Z}\p{P}]+/u)) {
    if (!token) continue
    out.push(token)
    for (const match of token.matchAll(/[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]+/g)) {
      const run = match[0]
      for (let i = 1; i < run.length; i++) out.push(run.slice(i, i + 12))
      if (run !== token) out.push(run.slice(0, 12))
    }
  }
  return out
}

// Query time: plain word split (MiniSearch's default), so a query is not broken into suffixes.
function tokenizeQuery(text: string): string[] {
  return text.split(/[\n\r\p{Z}\p{P}]+/u).filter(Boolean)
}

function sidebarEn(): DefaultTheme.SidebarItem[] {
  return [
    {
      text: 'Getting started',
      items: [
        { text: 'Introduction', link: '/' },
        { text: 'Install', link: '/install' },
        { text: 'Quick start', link: '/quick-start' },
      ],
    },
    {
      text: 'Using dudu',
      items: [
        { text: 'Coding agents', link: '/agents' },
        { text: 'The desktop app', link: '/desktop' },
        { text: 'iPhone & iPad', link: '/mobile' },
        { text: 'Notifications', link: '/notifications' },
        { text: 'Remote machines (SSH)', link: '/remote-machines' },
        { text: 'Headless daemon', link: '/daemon' },
      ],
    },
    {
      text: 'Reference',
      items: [
        { text: 'Configuration & environment', link: '/configuration' },
        { text: 'Security', link: '/security' },
        { text: 'Troubleshooting', link: '/troubleshooting' },
        { text: 'Build from source', link: '/build-from-source' },
        { text: 'Privacy', link: '/privacy' },
      ],
    },
    {
      text: 'Design notes',
      collapsed: true,
      items: [
        { text: 'Overview', link: '/design/' },
        { text: 'The orchestrator', link: '/design/orchestrator' },
        { text: 'Delivery reliability', link: '/design/delivery-reliability' },
        { text: 'Fixing stuck orchestrators', link: '/design/stuck-root-fix' },
        { text: 'Message routing', link: '/design/message-routing' },
        { text: 'Always-on orchestrator', link: '/design/always-on' },
        { text: 'Model selection', link: '/design/model-selection' },
        { text: 'Cross-model advisor', link: '/design/advisor' },
        { text: 'Memory consolidation', link: '/design/memory-consolidation' },
        { text: 'Repo docs in the Library', link: '/design/library-repo-docs' },
        { text: 'Temp sessions', link: '/design/temp-sessions' },
        { text: 'Multi-repo changes', link: '/design/multi-repo-diff' },
        { text: 'Remote projects', link: '/design/remote-projects' },
        { text: 'Token analytics', link: '/design/token-analytics' },
      ],
    },
    {
      text: 'Research reports',
      collapsed: true,
      items: [
        { text: 'Rotation vs. compaction', link: '/design/rotation-vs-compaction' },
        { text: 'Threads and helpers', link: '/design/threads-and-helpers' },
        { text: 'Delivering reports', link: '/design/deliver-vs-wait' },
        { text: 'Library and Memory', link: '/design/library-memory' },
      ],
    },
  ]
}

function sidebarZh(): DefaultTheme.SidebarItem[] {
  return [
    {
      text: '入门',
      items: [
        { text: '简介', link: '/zh/' },
        { text: '安装', link: '/zh/install' },
        { text: '快速上手', link: '/zh/quick-start' },
      ],
    },
    {
      text: '使用 dudu',
      items: [
        { text: '编程 Agent', link: '/zh/agents' },
        { text: '桌面端', link: '/zh/desktop' },
        { text: 'iPhone 与 iPad', link: '/zh/mobile' },
        { text: '通知推送', link: '/zh/notifications' },
        { text: '远程机器（SSH）', link: '/zh/remote-machines' },
        { text: '无界面守护进程', link: '/zh/daemon' },
      ],
    },
    {
      text: '参考',
      items: [
        { text: '配置与环境变量', link: '/zh/configuration' },
        { text: '安全', link: '/zh/security' },
        { text: '故障排查', link: '/zh/troubleshooting' },
        { text: '从源码构建', link: '/zh/build-from-source' },
        { text: '隐私', link: '/zh/privacy' },
      ],
    },
    {
      text: '设计文档',
      collapsed: true,
      items: [
        { text: '概览', link: '/zh/design/' },
        { text: '协调者主对话', link: '/zh/design/orchestrator' },
        { text: '消息投递可靠性', link: '/zh/design/delivery-reliability' },
        { text: '根治「卡住干活」', link: '/zh/design/stuck-root-fix' },
        { text: '消息调度与路由', link: '/zh/design/message-routing' },
        { text: '长时间值守', link: '/zh/design/always-on' },
        { text: '模型选择', link: '/zh/design/model-selection' },
        { text: '跨模型 Advisor', link: '/zh/design/advisor' },
        { text: '后台记忆整理', link: '/zh/design/memory-consolidation' },
        { text: 'Library 收录仓库文档', link: '/zh/design/library-repo-docs' },
        { text: '临时会话', link: '/zh/design/temp-sessions' },
        { text: '任务级多仓改动', link: '/zh/design/multi-repo-diff' },
        { text: '远程项目与多文件夹', link: '/zh/design/remote-projects' },
        { text: 'Token 统计', link: '/zh/design/token-analytics' },
      ],
    },
    {
      text: '调研报告',
      collapsed: true,
      items: [
        { text: '轮换还是上下文压缩', link: '/zh/design/rotation-vs-compaction' },
        { text: '线程 worker 与 helper', link: '/zh/design/threads-and-helpers' },
        { text: '汇报推送还是等待', link: '/zh/design/deliver-vs-wait' },
        { text: 'Library 与记忆', link: '/zh/design/library-memory' },
      ],
    },
  ]
}

export default defineConfig({
  base: '/docs/',
  cleanUrls: true,
  lastUpdated: false,
  appearance: 'force-dark',
  title: 'dudu docs',
  description: 'Documentation for dudu, the desktop and mobile client for coordinating coding agents on your own machine.',
  head: [
    ['link', { rel: 'icon', type: 'image/png', href: '/docs/favicon.png' }],
    ['link', { rel: 'apple-touch-icon', href: '/docs/icon.png' }],
    ['meta', { name: 'theme-color', content: '#0a0a0c' }],
    // Shared with the website: opens /docs/zh/ for browsers that prefer Chinese
    // and remembers a language picked from the menu (site/assets/lang.js).
    ['script', { src: '/assets/lang.js' }],
  ],
  sitemap: { hostname: `${SITE}/docs/` },
  themeConfig: {
    logo: { src: '/icon.png', alt: '' },
    siteTitle: 'dudu docs',
    socialLinks: [{ icon: 'github', link: REPO }],
    search: {
      provider: 'local',
      options: {
        miniSearch: {
          options: { tokenize: tokenizeForIndex },
          searchOptions: { tokenize: tokenizeQuery },
        },
        locales: {
          zh: {
              translations: {
                button: { buttonText: '搜索', buttonAriaLabel: '搜索' },
                modal: {
                  displayDetails: '显示详细列表',
                  resetButtonTitle: '清除查询',
                  backButtonTitle: '关闭搜索',
                  noResultsText: '没有找到结果',
                  footer: {
                    selectText: '选择',
                    selectKeyAriaLabel: '回车',
                    navigateText: '切换',
                    navigateUpKeyAriaLabel: '上',
                    navigateDownKeyAriaLabel: '下',
                    closeText: '关闭',
                    closeKeyAriaLabel: 'Esc',
                  },
                },
              },
          },
        },
      },
    },
    outline: { level: [2, 3] },
  },
  locales: {
    root: {
      label: 'English',
      lang: 'en',
      themeConfig: {
        nav: [
          { text: 'Home', link: `${SITE}/`, target: '_self' },
          { text: 'Docs', link: '/' },
          { text: 'Download', link: `${SITE}/download/`, target: '_self' },
        ],
        sidebar: sidebarEn(),
        editLink: {
          pattern: `${REPO}/edit/main/docs-site/:path`,
          text: 'Edit this page on GitHub',
        },
        footer: {
          message: 'dudu · MIT licensed',
        },
      },
    },
    zh: {
      label: '简体中文',
      lang: 'zh-CN',
      link: '/zh/',
      title: 'dudu 文档',
      description: 'dudu 文档：在你自己的机器上协调编程 Agent 的桌面与手机客户端。',
      themeConfig: {
        siteTitle: 'dudu 文档',
        nav: [
          { text: '首页', link: `${SITE}/zh/`, target: '_self' },
          { text: '文档', link: '/zh/' },
          { text: '下载', link: `${SITE}/zh/download/`, target: '_self' },
        ],
        sidebar: sidebarZh(),
        editLink: {
          pattern: `${REPO}/edit/main/docs-site/:path`,
          text: '在 GitHub 上编辑此页',
        },
        footer: {
          message: 'dudu · MIT 许可',
        },
        outline: { level: [2, 3], label: '本页内容' },
        docFooter: { prev: '上一页', next: '下一页' },
        returnToTopLabel: '回到顶部',
        sidebarMenuLabel: '菜单',
        langMenuLabel: '切换语言',
        darkModeSwitchLabel: '外观',
        skipToContentLabel: '跳到正文',
        notFound: {
          title: '页面不存在',
          quote: '这个地址没有对应的文档页面。',
          linkLabel: '回到文档首页',
          linkText: '回到文档首页',
        },
      },
    },
  },
})
