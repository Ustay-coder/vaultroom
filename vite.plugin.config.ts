import { defineConfig } from 'vite';

/** 옵시디언 플러그인. 볼트의 .obsidian/plugins/vaultroom에 dist-plugin의 파일을 그대로 넣으면 된다. */
export default defineConfig({
  publicDir: false,
  plugins: [
    {
      name: 'manifest',
      async generateBundle() {
        for (const [fileName, path] of [['manifest.json', 'manifest.json'], ['styles.css', 'src/plugin/styles.css']] as const) {
          this.emitFile({ type: 'asset', fileName, source: await this.fs.readFile(path) });
        }
      },
    },
  ],
  build: {
    outDir: 'dist-plugin',
    target: 'es2022',
    lib: { entry: 'src/plugin/main.ts', formats: ['cjs'], fileName: () => 'main.js' },
    rollupOptions: { external: ['obsidian'], output: { exports: 'default' } },
  },
});
