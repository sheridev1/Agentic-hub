import vue from '@vitejs/plugin-vue'
import { quasar, transformAssetUrls } from '@quasar/vite-plugin'
import { defineConfig } from 'vite'

export default defineConfig({
  root: 'web',
  build: { outDir: '../dist', emptyOutDir: true },
  plugins: [vue({ template: { transformAssetUrls } }), quasar()],
  server: { proxy: { '/api': 'http://127.0.0.1:3456' } }
})
