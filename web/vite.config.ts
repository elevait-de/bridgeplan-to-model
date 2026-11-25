import react from "@vitejs/plugin-react"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const entryCandidates = {
  start: path.resolve(__dirname, "index.html"),
  labeler: path.resolve(__dirname, "labeler/index.html"),
  bridge: path.resolve(__dirname, "bridge.html"),
}

const rollupInput = Object.fromEntries(
  Object.entries(entryCandidates).filter(([, entryPath]) => fs.existsSync(entryPath))
)

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    port: 3000,
    host: "localhost",
    proxy: {
      "/api": {
        target: "http://localhost:8080",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
    assetsDir: "assets",
    rollupOptions: {
      input: rollupInput,
    },
  },
  optimizeDeps: {
    include: ["pdfjs-dist"],
  },
})
