#!/usr/bin/env node
/**
 * mcp-http-inspect — HTTP / REST debugging for Claude / Cursor.
 * Built by dpm (digital product mill). MIT License.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { createHmac } from "node:crypto";

const USER_AGENT = "mcp-http-inspect/0.1.0";
const MAX_BODY_BYTES = 5 * 1024 * 1024; // 5MB cap on response body capture
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const TOOLS = [
  {
    name: "request",
    description:
      "Send an HTTP request. Read-only methods (GET/HEAD/OPTIONS) work by default; mutation methods (POST/PUT/PATCH/DELETE) require allow_mutations: true.",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string", default: "GET" },
        url: { type: "string" },
        headers: { type: "object", additionalProperties: { type: "string" } },
        body: { type: "string", description: "Request body as string (use JSON.stringify for JSON)" },
        follow_redirects: { type: "boolean", default: true },
        allow_mutations: { type: "boolean", default: false, description: "Required to use POST/PUT/PATCH/DELETE" },
        timeout_ms: { type: "integer", default: 30000, minimum: 1000, maximum: 120000 },
      },
      required: ["url"],
    },
  },
  {
    name: "compare_responses",
    description: "Send GET requests to two URLs and return a structured diff: status, headers, body summary, and notable differences.",
    inputSchema: {
      type: "object",
      properties: {
        url_a: { type: "string" },
        url_b: { type: "string" },
        headers: { type: "object", additionalProperties: { type: "string" } },
      },
      required: ["url_a", "url_b"],
    },
  },
  {
    name: "inspect_cors",
    description: "Perform a CORS preflight (OPTIONS) followed by the actual request. Reports which Access-Control headers are present and whether the request would be allowed by a browser.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        origin: { type: "string", default: "https://example.com" },
        method: { type: "string", default: "GET" },
        request_headers: { type: "array", items: { type: "string" }, description: "Headers the actual request will send" },
      },
      required: ["url"],
    },
  },
  {
    name: "decode_jwt_from_header",
    description: "Extract a JWT from an Authorization header (Bearer token) and decode it. Optionally verify HMAC signature with a secret.",
    inputSchema: {
      type: "object",
      properties: {
        authorization: { type: "string", description: "Authorization header value (e.g. 'Bearer eyJ...')" },
        verify_secret: { type: "string", description: "Optional HMAC secret to verify signature" },
      },
      required: ["authorization"],
    },
  },
  {
    name: "explain_status",
    description: "Explain an HTTP status code: category, official meaning, RFC reference, common causes.",
    inputSchema: {
      type: "object",
      properties: { code: { type: "integer", minimum: 100, maximum: 599 } },
      required: ["code"],
    },
  },
];

// ────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────

async function doFetch(url: string, init: RequestInit, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: { "User-Agent": USER_AGENT, ...(init.headers as any) },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function captureResponse(res: Response) {
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => (headers[k] = v));
  const contentType = res.headers.get("content-type") || "";
  let body: string;
  let parsedJson: any = undefined;
  const contentLength = parseInt(res.headers.get("content-length") || "0", 10);
  if (contentLength > MAX_BODY_BYTES) {
    body = `[body too large: ${contentLength} bytes, max ${MAX_BODY_BYTES}]`;
  } else {
    body = await res.text();
    if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
      body = body.slice(0, 50000) + `\n... [truncated; ${body.length - 50000} more chars]`;
    }
    if (contentType.includes("application/json")) {
      try {
        parsedJson = JSON.parse(body);
      } catch {
        // not parseable
      }
    }
  }
  return {
    status: res.status,
    status_text: res.statusText,
    final_url: res.url,
    redirected: res.redirected,
    headers,
    body,
    body_json: parsedJson,
    body_bytes: Buffer.byteLength(body, "utf8"),
  };
}

const STATUS_INFO: Record<number, { meaning: string; common: string; rfc: string }> = {
  100: { meaning: "Continue", common: "Server got initial part, continue", rfc: "RFC 9110 §15.2.1" },
  200: { meaning: "OK", common: "Standard success", rfc: "RFC 9110 §15.3.1" },
  201: { meaning: "Created", common: "Resource created (POST/PUT)", rfc: "RFC 9110 §15.3.2" },
  204: { meaning: "No Content", common: "Success, no body (DELETE)", rfc: "RFC 9110 §15.3.5" },
  301: { meaning: "Moved Permanently", common: "Resource moved, update URL", rfc: "RFC 9110 §15.4.2" },
  302: { meaning: "Found", common: "Temporary redirect", rfc: "RFC 9110 §15.4.3" },
  304: { meaning: "Not Modified", common: "Cache is valid", rfc: "RFC 9110 §15.4.5" },
  307: { meaning: "Temporary Redirect", common: "Same method preserved", rfc: "RFC 9110 §15.4.8" },
  308: { meaning: "Permanent Redirect", common: "Like 301 but method preserved", rfc: "RFC 9110 §15.4.9" },
  400: { meaning: "Bad Request", common: "Malformed request / invalid JSON / missing field", rfc: "RFC 9110 §15.5.1" },
  401: { meaning: "Unauthorized", common: "Missing or invalid auth credentials", rfc: "RFC 9110 §15.5.2" },
  403: { meaning: "Forbidden", common: "Authenticated but no permission", rfc: "RFC 9110 §15.5.4" },
  404: { meaning: "Not Found", common: "Resource doesn't exist", rfc: "RFC 9110 §15.5.5" },
  405: { meaning: "Method Not Allowed", common: "Wrong HTTP method for the URL", rfc: "RFC 9110 §15.5.6" },
  409: { meaning: "Conflict", common: "State conflict (concurrent edit, duplicate key)", rfc: "RFC 9110 §15.5.10" },
  410: { meaning: "Gone", common: "Resource permanently removed", rfc: "RFC 9110 §15.5.11" },
  413: { meaning: "Content Too Large", common: "Request body exceeds limit", rfc: "RFC 9110 §15.5.14" },
  415: { meaning: "Unsupported Media Type", common: "Wrong Content-Type", rfc: "RFC 9110 §15.5.16" },
  422: { meaning: "Unprocessable Content", common: "Validation error", rfc: "RFC 9110 §15.5.21" },
  429: { meaning: "Too Many Requests", common: "Rate limited; check Retry-After header", rfc: "RFC 6585 §4" },
  500: { meaning: "Internal Server Error", common: "Server bug / unhandled exception", rfc: "RFC 9110 §15.6.1" },
  502: { meaning: "Bad Gateway", common: "Upstream service returned error", rfc: "RFC 9110 §15.6.3" },
  503: { meaning: "Service Unavailable", common: "Server overloaded or down for maintenance", rfc: "RFC 9110 §15.6.4" },
  504: { meaning: "Gateway Timeout", common: "Upstream service didn't respond in time", rfc: "RFC 9110 §15.6.5" },
};

// ────────────────────────────────────────────────────────────────────
// Tool implementations
// ────────────────────────────────────────────────────────────────────

const tools: Record<string, (args: any) => Promise<any>> = {
  async request({ method = "GET", url, headers, body, follow_redirects = true, allow_mutations = false, timeout_ms = 30000 }) {
    const upper = method.toUpperCase();
    if (!SAFE_METHODS.has(upper) && !allow_mutations) {
      throw new Error(`Method ${upper} requires allow_mutations: true (safety default).`);
    }
    const res = await doFetch(url, {
      method: upper,
      headers,
      body: body && !SAFE_METHODS.has(upper) ? body : undefined,
      redirect: follow_redirects ? "follow" : "manual",
    }, timeout_ms);
    return captureResponse(res);
  },

  async compare_responses({ url_a, url_b, headers }) {
    const [a, b] = await Promise.all([
      doFetch(url_a, { method: "GET", headers }).then(captureResponse),
      doFetch(url_b, { method: "GET", headers }).then(captureResponse),
    ]);
    const status_match = a.status === b.status;
    const length_diff = a.body_bytes - b.body_bytes;
    const header_diffs: string[] = [];
    const allKeys = new Set([...Object.keys(a.headers), ...Object.keys(b.headers)]);
    for (const k of allKeys) {
      if (a.headers[k] !== b.headers[k]) {
        header_diffs.push(`${k}: '${a.headers[k] ?? ""}' vs '${b.headers[k] ?? ""}'`);
      }
    }
    return {
      url_a,
      url_b,
      status_match,
      status: { a: a.status, b: b.status },
      length_diff_bytes: length_diff,
      header_differences: header_diffs.slice(0, 30),
      header_diff_count: header_diffs.length,
      body_a_preview: a.body.slice(0, 500),
      body_b_preview: b.body.slice(0, 500),
    };
  },

  async inspect_cors({ url, origin = "https://example.com", method = "GET", request_headers = [] }) {
    // Preflight (OPTIONS)
    const preflightHeaders: Record<string, string> = {
      Origin: origin,
      "Access-Control-Request-Method": method.toUpperCase(),
    };
    if (request_headers.length) {
      preflightHeaders["Access-Control-Request-Headers"] = request_headers.join(", ");
    }
    const preflight = await doFetch(url, { method: "OPTIONS", headers: preflightHeaders });
    const pHeaders: Record<string, string> = {};
    preflight.headers.forEach((v, k) => (pHeaders[k] = v));

    // Actual request
    const actual = await doFetch(url, {
      method: method.toUpperCase(),
      headers: { Origin: origin },
    });
    const aHeaders: Record<string, string> = {};
    actual.headers.forEach((v, k) => (aHeaders[k] = v));

    const acao = aHeaders["access-control-allow-origin"];
    const allowed = !!acao && (acao === "*" || acao === origin);

    return {
      url,
      origin,
      method,
      preflight: {
        status: preflight.status,
        access_control_allow_origin: pHeaders["access-control-allow-origin"],
        access_control_allow_methods: pHeaders["access-control-allow-methods"],
        access_control_allow_headers: pHeaders["access-control-allow-headers"],
        access_control_max_age: pHeaders["access-control-max-age"],
      },
      actual: {
        status: actual.status,
        access_control_allow_origin: acao,
        access_control_allow_credentials: aHeaders["access-control-allow-credentials"],
        access_control_expose_headers: aHeaders["access-control-expose-headers"],
      },
      would_browser_allow: allowed,
    };
  },

  async decode_jwt_from_header({ authorization, verify_secret }) {
    const m = authorization.match(/^Bearer\s+(\S+)/i);
    if (!m) throw new Error("Authorization header is not a Bearer token");
    const token = m[1];
    const parts = token.split(".");
    if (parts.length !== 3) throw new Error("Invalid JWT format (expected 3 parts)");
    const decode = (s: string) => {
      let b64 = s.replace(/-/g, "+").replace(/_/g, "/");
      while (b64.length % 4 !== 0) b64 += "=";
      return JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
    };
    const header = decode(parts[0]);
    const payload = decode(parts[1]);
    const result: any = { header, payload, signature_present: parts[2].length > 0 };
    if (payload.exp) {
      result.expires_at = new Date(payload.exp * 1000).toISOString();
      result.expired = payload.exp * 1000 < Date.now();
    }
    if (verify_secret) {
      const expected = createHmac("sha256", verify_secret)
        .update(`${parts[0]}.${parts[1]}`)
        .digest("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
      result.signature_valid = expected === parts[2];
    }
    return result;
  },

  async explain_status({ code }) {
    const info = STATUS_INFO[code];
    let category = "Unknown";
    if (code >= 100 && code < 200) category = "Informational";
    else if (code >= 200 && code < 300) category = "Success";
    else if (code >= 300 && code < 400) category = "Redirection";
    else if (code >= 400 && code < 500) category = "Client Error";
    else if (code >= 500 && code < 600) category = "Server Error";
    return {
      code,
      category,
      meaning: info?.meaning ?? "(no specific entry)",
      common_causes: info?.common ?? "See RFC 9110 for full specification.",
      rfc: info?.rfc ?? "RFC 9110",
    };
  },
};

const server = new Server(
  { name: "mcp-http-inspect", version: "0.1.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const fn = tools[name];
  if (!fn) return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  try {
    const result = await fn(args ?? {});
    return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
console.error("mcp-http-inspect running on stdio");
