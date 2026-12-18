import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
//
// 2つの版を同じコードから作る。
//   通常版        : npm run build            → dist/            → https://inuyama119.github.io/CPR-app/
//   シンポジウム版: vite build --mode symposium → dist/symposium/ → https://inuyama119.github.io/CPR-app/symposium/
// シンポジウム版は救急シンポジウムの関係者配布用。アンケートを出さず、「関係者配布用」と表示する。
// 画面の出し分けは src/edition.js を参照。
export default defineConfig(({ mode }) => {
  const isSymposium = mode === 'symposium'
  return {
    base: isSymposium ? '/CPR-app/symposium/' : '/CPR-app/',
    build: { outDir: isSymposium ? 'dist/symposium' : 'dist' },
    plugins: [
      react(),
      {
        name: 'edition-title',
        transformIndexHtml: (html) =>
          isSymposium
            ? html.replace(/<title>[^<]*<\/title>/, '<title>胸骨圧迫マスター（関係者配布用）| CPR Evaluation</title>')
            : html,
      },
    ],
  }
})
