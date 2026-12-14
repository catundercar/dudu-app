// Default theme without the bundled Inter font: the docs use system fonts,
// like the rest of getdudu.app, and load nothing from other hosts.
import DefaultTheme from 'vitepress/theme-without-fonts'
import { useRoute, type Theme } from 'vitepress'
import { nextTick, onMounted, watch } from 'vue'
import './custom.css'

let diagramCount = 0

// The design notes draw diagrams in ```mermaid blocks. Turn each one into an
// SVG after the page renders; mermaid is only loaded on pages that have one.
// If a diagram fails to render, its source stays as a code block.
async function renderDiagrams() {
  const blocks = document.querySelectorAll<HTMLElement>('.vp-doc div.language-mermaid')
  if (!blocks.length) return
  const { default: mermaid } = await import('mermaid')
  mermaid.initialize({ startOnLoad: false, theme: 'dark', securityLevel: 'strict' })
  for (const block of blocks) {
    const source = block.querySelector('code')?.textContent ?? ''
    const id = `mermaid-${++diagramCount}`
    try {
      const { svg } = await mermaid.render(id, source)
      const figure = document.createElement('div')
      figure.className = 'mermaid-diagram'
      figure.innerHTML = svg
      block.replaceWith(figure)
    } catch {
      document.getElementById(`d${id}`)?.remove()
    }
  }
}

export default {
  extends: DefaultTheme,
  setup() {
    const route = useRoute()
    onMounted(renderDiagrams)
    watch(() => route.path, () => nextTick(renderDiagrams))
  },
} satisfies Theme
