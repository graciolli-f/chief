#!/usr/bin/env node
import { startStdioServer } from './mcp.mjs';

process.on('uncaughtException', (err) => {
  try {
    process.stderr.write(`[agy-sessions] Uncaught exception: ${err?.message || String(err)}\n`);
  } catch {
    // ignore
  }
  process.exitCode = 1;
});

process.on('unhandledRejection', (reason) => {
  try {
    const msg = reason instanceof Error ? reason.message : String(reason);
    process.stderr.write(`[agy-sessions] Unhandled rejection: ${msg}\n`);
  } catch {
    // ignore
  }
  process.exitCode = 1;
});

await startStdioServer();
