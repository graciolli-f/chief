import { TOOL_DEFINITIONS, ToolInputError, invokeTool, isKnownTool } from './tools.mjs';

export const SERVER_NAME = 'agy-sessions';
export const SERVER_VERSION = '0.1.0';
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
export const MAX_MESSAGE_BYTES = 2 * 1024 * 1024; // 2 MiB max single JSON-RPC frame

export const JSON_RPC_ERRORS = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
});

function makeErrorResponse(id, code, message) {
  return {
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: { code, message },
  };
}

function makeResultResponse(id, result) {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidId(id) {
  return id === null || typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
}

function negotiateProtocolVersion(requested) {
  if (typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) {
    return requested;
  }
  return SUPPORTED_PROTOCOL_VERSIONS[0];
}

/**
 * Handle a single raw JSON-RPC 2.0 text line and return a response object or null (for notifications).
 */
export async function handleJsonRpcLine(rawLine, { env = process.env, logError = null } = {}) {
  let msg;
  try {
    msg = JSON.parse(rawLine);
  } catch {
    return makeErrorResponse(null, JSON_RPC_ERRORS.PARSE_ERROR, 'Parse error: invalid JSON.');
  }

  if (!isPlainObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method) {
    const respId = isPlainObject(msg) && isValidId(msg.id) ? msg.id : null;
    return makeErrorResponse(
      respId,
      JSON_RPC_ERRORS.INVALID_REQUEST,
      'Invalid Request: expected JSON-RPC 2.0 request object with string method.'
    );
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  if (hasId && !isValidId(msg.id)) {
    return makeErrorResponse(
      null,
      JSON_RPC_ERRORS.INVALID_REQUEST,
      'Invalid Request: id must be a string, finite number, or null.'
    );
  }

  const id = msg.id;
  const method = msg.method;
  const params = msg.params;

  // Notifications (no id) must not receive a response
  if (!hasId) {
    return null;
  }

  if (method === 'initialize') {
    if (params !== undefined && !isPlainObject(params)) {
      return makeErrorResponse(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Invalid params: expected object.');
    }
    const protocolVersion = negotiateProtocolVersion(params?.protocolVersion);
    return makeResultResponse(id, {
      protocolVersion,
      capabilities: {
        tools: {
          listChanged: false,
        },
      },
      serverInfo: {
        name: SERVER_NAME,
        version: SERVER_VERSION,
      },
    });
  }

  if (method === 'ping') {
    return makeResultResponse(id, {});
  }

  if (method.startsWith('notifications/')) {
    return makeResultResponse(id, {});
  }

  if (method === 'tools/list') {
    if (params !== undefined && !isPlainObject(params)) {
      return makeErrorResponse(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Invalid params: expected object.');
    }
    return makeResultResponse(id, {
      tools: TOOL_DEFINITIONS,
    });
  }

  if (method === 'tools/call') {
    if (!isPlainObject(params) || typeof params.name !== 'string' || !params.name.trim()) {
      return makeErrorResponse(
        id,
        JSON_RPC_ERRORS.INVALID_PARAMS,
        'Invalid params: tools/call requires object params with string "name".'
      );
    }
    if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
      return makeErrorResponse(
        id,
        JSON_RPC_ERRORS.INVALID_PARAMS,
        'Invalid params: "arguments" must be a JSON object when provided.'
      );
    }

    const toolName = params.name.trim();
    if (!isKnownTool(toolName)) {
      return makeErrorResponse(id, JSON_RPC_ERRORS.INVALID_PARAMS, `Unknown tool: ${toolName}`);
    }

    try {
      const result = await invokeTool(toolName, params.arguments || {}, { env });
      return makeResultResponse(id, {
        content: [
          {
            type: 'text',
            text: JSON.stringify(result, null, 2),
          },
        ],
      });
    } catch (err) {
      if (err instanceof ToolInputError) {
        return makeResultResponse(id, {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ error: err.message }),
            },
          ],
          isError: true,
        });
      }
      if (typeof logError === 'function') {
        logError(`[agy-sessions] Internal error in ${toolName}: ${err?.message || String(err)}`);
      }
      return makeErrorResponse(id, JSON_RPC_ERRORS.INTERNAL_ERROR, 'Internal server error.');
    }
  }

  return makeErrorResponse(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`);
}

/**
 * Start a bounded newline-delimited JSON-RPC 2.0 MCP server over stdio streams.
 * Writes ONLY valid JSON-RPC 2.0 frames to output; logs exclusively to errorStream (stderr).
 */
export function startStdioServer({
  input = process.stdin,
  output = process.stdout,
  errorStream = process.stderr,
  env = process.env,
  maxMessageBytes = MAX_MESSAGE_BYTES,
} = {}) {
  const logError = (msg) => {
    try {
      errorStream.write(`${msg}\n`);
    } catch {
      // ignore stderr write failures
    }
  };

  let outputBroken = false;
  output.on('error', (err) => {
    if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) {
      outputBroken = true;
      return;
    }
    logError(`[agy-sessions] stdout error: ${err?.message || String(err)}`);
  });

  function sendResponse(response) {
    if (!response || outputBroken) return;
    try {
      output.write(`${JSON.stringify(response)}\n`);
    } catch {
      outputBroken = true;
    }
  }

  // Serialize message handling in arrival order while bounding incoming frame sizes
  let chain = Promise.resolve();
  let lineChunks = [];
  let lineBytes = 0;
  let lineOversized = false;

  function dispatchLine(buf, oversized) {
    if (oversized) {
      chain = chain.then(() => {
        sendResponse(
          makeErrorResponse(
            null,
            JSON_RPC_ERRORS.INVALID_REQUEST,
            `Invalid Request: message exceeds maximum size of ${maxMessageBytes} bytes.`
          )
        );
      });
      return;
    }

    if (buf.length > 0 && buf[buf.length - 1] === 0x0d) {
      buf = buf.subarray(0, buf.length - 1);
    }
    const line = buf.toString('utf8').trim();
    if (!line) return;

    chain = chain.then(async () => {
      try {
        const resp = await handleJsonRpcLine(line, { env, logError });
        if (resp) sendResponse(resp);
      } catch (err) {
        logError(`[agy-sessions] Unexpected dispatch error: ${err?.message || String(err)}`);
      }
    });
  }

  function appendBytes(seg) {
    if (seg.length === 0 || lineOversized) return;
    if (lineBytes + seg.length > maxMessageBytes) {
      lineOversized = true;
      lineChunks = [];
      lineBytes = 0;
      return;
    }
    lineChunks.push(seg);
    lineBytes += seg.length;
  }

  function flushLine() {
    const oversized = lineOversized;
    const buf =
      oversized || lineBytes === 0
        ? Buffer.alloc(0)
        : lineChunks.length === 1
          ? lineChunks[0]
          : Buffer.concat(lineChunks, lineBytes);
    lineChunks = [];
    lineBytes = 0;
    lineOversized = false;
    dispatchLine(buf, oversized);
  }

  return new Promise((resolve) => {
    input.on('data', (rawChunk) => {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(String(rawChunk), 'utf8');
      let start = 0;
      while (start < chunk.length) {
        const nl = chunk.indexOf(0x0a, start);
        if (nl === -1) {
          appendBytes(chunk.subarray(start));
          break;
        }
        appendBytes(chunk.subarray(start, nl));
        flushLine();
        start = nl + 1;
      }
    });

    input.on('end', () => {
      if (lineBytes > 0 || lineOversized) {
        flushLine();
      }
      chain.finally(() => resolve());
    });

    input.on('error', (err) => {
      logError(`[agy-sessions] stdin error: ${err?.message || String(err)}`);
      chain.finally(() => resolve());
    });
  });
}
