import { defineConfig } from 'vitest/config';

// Opt-in tests that talk to a real, logged-in Codex CLI. Run with: npm run test:real
export default defineConfig({ test: { include: ['tests/real/**/*.test.ts'], testTimeout: 180000 } });
