import { defineConfig } from 'vitest/config'

// The vitest floor in devDependencies is 4.1, and it is not a style choice. In 3.x a worker sends `onTaskUpdate` as a
// request that waits for the main thread's reply under birpc's fixed 60s window, and the worker's one-way events
// are only onUserConsoleLog, onCollected and onCancel; vitest 4 puts onTaskUpdate in that event list, so no reply
// is owed. Measured with one command on one box: 3.2.7 failed 2 runs of 2 on main 6f78bed and 2 of 2 on this
// branch with `Timeout calling "onTaskUpdate"` and every test passed, and 4.1.12 passed 2 of 2.
export default defineConfig({
  test: { setupFiles: ['./test/setup.ts'] },
})
