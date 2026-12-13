import type { McpServer } from '@modelcontextprotocol/server';

/**
 * The budget fixtures finish setup before issuing the blocked tools/call batch.
 * Count those handlers through settlement, not transport replies: cancelled
 * calls can keep running on the server and never send a reply at all.
 */
export function observeToolHandlers(mcp: McpServer) {
  const active = new Set<AbortSignal>();

  mcp.server.use('tools/call', async (request, ctx, next) => {
    // Each request has its own signal. Cancellation marks it but does not
    // release the handler: the underlying work may still be held at a gate.
    const { signal } = ctx.mcpReq;
    active.add(signal);
    try {
      return await next(request, ctx);
    } finally {
      active.delete(signal);
    }
  });

  return {
    get count(): number { return active.size; },
    allAborted(expected: number): boolean {
      return active.size === expected && [...active].every(signal => signal.aborted);
    }
  };
}
