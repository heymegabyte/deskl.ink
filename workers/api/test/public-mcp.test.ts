/**
 * Public MCP surface tests — the estate-standard `@theme.tools/mcp-worker` scaffold wired with
 * deskl.ink's read-first domain tools. Exercises the Hono app directly via `app.request()` (plain
 * node, no Workers pool): initialize → serverInfo, tools/list → our tools, an allowed tools/call →
 * result, an unknown tool → isError, and the server card. We test OUR wiring + tool behavior, not
 * the protocol core (which is unit-tested inside the package at its source).
 */

import { describe, expect, it } from 'vitest';
import { publicMcp } from '../src/routes/public-mcp.js';

/** POST a JSON-RPC envelope to /mcp and return { status, json }. */
async function rpc(method: string, params?: unknown, id: number | string = 1) {
  const res = await publicMcp.request('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const json = (await res.json()) as Record<string, any>;
  return { status: res.status, json };
}

describe('deskl.ink public MCP server', () => {
  it('initialize → 200 with serverInfo.name = deskl.ink and a protocol version', async () => {
    const { status, json } = await rpc('initialize', { protocolVersion: '2025-06-18' });
    expect(status).toBe(200);
    expect(json.jsonrpc).toBe('2.0');
    expect(json.result?.serverInfo?.name).toBe('deskl.ink');
    expect(typeof json.result?.protocolVersion).toBe('string');
  });

  it('tools/list → advertises the four read-first deskl.ink tools', async () => {
    const { status, json } = await rpc('tools/list');
    expect(status).toBe(200);
    const names = (json.result?.tools ?? []).map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(['deskl_info', 'estimate_hourly_cost', 'list_distros', 'list_sizes']);
  });

  it('tools/call deskl_info → a successful result carrying the product overview', async () => {
    const { status, json } = await rpc('tools/call', { name: 'deskl_info', arguments: {} });
    expect(status).toBe(200);
    expect(json.result?.isError).toBeFalsy();
    expect(json.result?.structuredContent?.name).toBe('deskl.ink');
    expect(Array.isArray(json.result?.content)).toBe(true);
    expect(json.result.content[0].type).toBe('text');
  });

  it('tools/call list_distros (filtered) → real releases from the shared catalog', async () => {
    const { status, json } = await rpc('tools/call', {
      name: 'list_distros',
      arguments: { distro: 'ubuntu', channel: 'lts' },
    });
    expect(status).toBe(200);
    expect(json.result?.isError).toBeFalsy();
    const releases = json.result?.structuredContent?.releases ?? [];
    expect(releases.length).toBeGreaterThan(0);
    for (const r of releases) {
      expect(r.distro).toBe('ubuntu');
      expect(r.channel).toBe('lts');
    }
  });

  it('tools/call estimate_hourly_cost → a low≤high USD range for a valid size', async () => {
    const { status, json } = await rpc('tools/call', {
      name: 'estimate_hourly_cost',
      arguments: { size: 'developer' },
    });
    expect(status).toBe(200);
    const range = json.result?.structuredContent?.estimatedUsdPerHour;
    expect(range.low).toBeGreaterThan(0);
    expect(range.high).toBeGreaterThanOrEqual(range.low);
  });

  it('tools/call with invalid arguments → JSON-RPC error (-32602)', async () => {
    const { status, json } = await rpc('tools/call', {
      name: 'estimate_hourly_cost',
      arguments: { size: 'gigantic' },
    });
    expect(status).toBe(200);
    expect(json.error?.code).toBe(-32602);
  });

  it('tools/call unknown tool → a result with isError: true (not a thrown error)', async () => {
    const { status, json } = await rpc('tools/call', { name: 'no_such_tool', arguments: {} });
    expect(status).toBe(200);
    expect(json.result?.isError).toBe(true);
    expect(json.result?.content?.[0]?.text).toContain('no_such_tool');
  });

  it('GET /.well-known/mcp.json → 200 server card naming deskl.ink and its tools', async () => {
    const res = await publicMcp.request('/.well-known/mcp.json');
    expect(res.status).toBe(200);
    const card = (await res.json()) as Record<string, any>;
    const name = card.name ?? card.serverInfo?.name ?? card.server?.name;
    expect(name).toBe('deskl.ink');
    const serialized = JSON.stringify(card);
    expect(serialized).toContain('deskl_info');
  });
});
