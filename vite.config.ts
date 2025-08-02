import { defineConfig } from 'vite'
import legacy from '@vitejs/plugin-legacy'
import { resolve } from 'path'

export default defineConfig({
  plugins: [
    legacy({
      targets: ['defaults', 'not IE 11']
    })
  ],
  resolve: {
    alias: {
      '@': resolve(__dirname, 'scripts'),
      '@models': resolve(__dirname, 'scripts/models'),
      '@core': resolve(__dirname, 'scripts/core'),
      '@types': resolve(__dirname, 'scripts/types'),
      '@utils': resolve(__dirname, 'scripts/utils')
    }
  },
  build: {
    target: 'node18',
    lib: {
      entry: resolve(__dirname, 'scripts/index.ts'),
      name: 'IPTV',
      fileName: 'iptv'
    },
    rollupOptions: {
      external: [
        'fs',
        'path',
        'os',
        'crypto',
        'stream',
        'events',
        'cluster',
        'worker_threads'
      ]
    },
    minify: 'terser',
    sourcemap: true,
    chunkSizeWarningLimit: 1000
  },
  optimizeDeps: {
    include: [
      'lodash',
      'axios',
      'chalk',
      '@freearhey/core'
    ]
  },
  server: {
    port: 3000,
    host: true
  }
})