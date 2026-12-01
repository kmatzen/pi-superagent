import { defineConfig } from 'vitest/config'

export default defineConfig({
  // The engine suites hold processes alive to the end of a file, so the IPC reply lands after the 10s default: runs 46549408215 and 46551143114 passed 971 tests, then exited 1.
  test: { setupFiles: ['./test/setup.ts'], teardownTimeout: 60_000 },
})
