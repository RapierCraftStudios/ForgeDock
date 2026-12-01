// Extends the default VitePress theme with the forgedock.io landing page (index.md → <Landing />).
import DefaultTheme from 'vitepress/theme'
import Landing from './Landing.vue'
import './custom.css'

export default {
  extends: DefaultTheme,
  enhanceApp({ app }) {
    app.component('Landing', Landing)
  },
}
