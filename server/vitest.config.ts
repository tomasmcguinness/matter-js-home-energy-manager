import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // All date maths runs in local time, like the firmware; pin it so tests are deterministic.
    env: { TZ: 'Europe/London' },
  },
})
