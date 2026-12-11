'use strict';

const { createHubRuntime } = require('./runtime');
const { startStdioMcpServer } = require('./mcp/protocol');

function main() {
  const runtime = createHubRuntime({ mcpParentRunId: process.env.AGENTS_MANAGER_MCP_PARENT_RUN_ID });
  startStdioMcpServer(runtime.mcpHandler, {
    input: process.stdin,
    output: process.stdout,
  });

  const shutdown = () => {
    runtime.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) {
  main();
}

module.exports = { main };
