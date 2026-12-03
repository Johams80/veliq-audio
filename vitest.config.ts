import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Pure DSP / engine math runs in node. Component and shell suites opt into a DOM
// with a `// @vitest-environment jsdom` docblock at the top of each file.
export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.test.{ts,tsx}'],
    setupFiles: ['tests/setup.ts'],
  },
});
