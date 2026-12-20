/**
 * Public, unauthenticated MCP server for deskl.ink — the estate-standard agent surface.
 *
 * Built on the shared `@theme.tools/mcp-worker` scaffold (`createMcpWorker()`), which owns the
 * MCP Streamable-HTTP transport + JSON-RPC 2.0 dispatch (initialize / ping / tools/list /
 * tools/call) and the `GET /.well-known/mcp.json` server card. We DO NOT reimplement the
 * protocol — we only bring deskl.ink's domain tools. This is mounted ADDITIVELY at the Worker
 * root so `POST /mcp` + `GET /.well-known/mcp.json` are served without touching any existing
 * route (per the agent-readable-by-default doctrine: expose every capability as a typed tool).
 *
 * Every tool here is READ-FIRST and side-effect-free: it answers questions about what deskl.ink
 * is and what Linux workstations a visitor could create (the shared compute catalog). There are
 * NO write / destructive / paid / auth-scoped tools on this public surface — creating, starting,
 * stopping, or billing a desktop stays behind the authenticated `/api/v1/*` control plane.
 */

import { createMcpWorker, type McpTool, type McpToolResult } from '@theme.tools/mcp-worker';
import { z } from 'zod';
import {
  COMPUTER_FORM_SPECS,
  COMPUTER_FORMS,
  CF_CONTAINER_RATES,
  DEFAULT_DESKTOP_OS,
  DESKTOP_SIZE_IDS,
  DESKTOP_SIZES,
  DISTRO_IDS,
  DISTRO_RELEASES,
  DISTROS,
  type ComputerForm,
  type DesktopSizeId,
  type DistroId,
} from '@deskl/shared';

/** Round a USD number to 4 decimals (fractions of a cent) without float noise. */
function usd(n: number): number {
  return Math.round(n * 10000) / 10000;
}

// ---------------------------------------------------------------------------
// Tool 1 — deskl_info: what deskl.ink is + how to get started. Pure static.
// ---------------------------------------------------------------------------
const infoTool: McpTool = {
  name: 'deskl_info',
  description:
    'Get an overview of deskl.ink: what the product is, how it works, and how a human or AI ' +
    'agent gets started with a browser-accessible Linux workstation. Takes no arguments.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  handler: (): McpToolResult => ({
    ok: true,
    data: {
      name: 'deskl.ink',
      tagline: 'A desktop for you. A computer for your AI.',
      summary:
        'Instantly available, browser-accessible Linux workstations — operable by a human, an AI ' +
        'agent, many cooperating agents, or a human and AI together. Cloudflare-native.',
      howItWorks:
        'Sign in at https://deskl.ink, create a workstation (pick a Linux distribution, a size, ' +
        'and a form), then open it — the browser becomes the Linux desktop. Everything persists ' +
        'when the machine stops, and it auto-stops after 10 idle minutes.',
      defaultOs: DEFAULT_DESKTOP_OS,
      getStarted: 'https://deskl.ink',
      distributionCount: DISTRO_IDS.length,
      releaseCount: DISTRO_RELEASES.length,
      sizes: DESKTOP_SIZE_IDS,
      forms: COMPUTER_FORMS,
    },
  }),
};

// ---------------------------------------------------------------------------
// Tool 2 — list_distros: the shared Linux release catalog (optional filters).
// ---------------------------------------------------------------------------
const listDistrosArgs = z
  .object({
    distro: z.enum(DISTRO_IDS).optional(),
    channel: z.enum(['fixed', 'lts', 'rolling']).optional(),
    form: z.enum(COMPUTER_FORMS).optional(),
  })
  .strict();

const listDistrosTool: McpTool = {
  name: 'list_distros',
  description:
    'List the Linux distribution releases a deskl.ink workstation can run. Optionally filter by ' +
    "`distro` (e.g. 'ubuntu', 'fedora', 'debian'), `channel` ('fixed' | 'lts' | 'rolling'), or " +
    "`form` ('desktop' | 'server'). Read-only — never creates anything.",
  inputSchema: {
    type: 'object',
    properties: {
      distro: { type: 'string', enum: [...DISTRO_IDS], description: 'Filter to one distribution.' },
      channel: {
        type: 'string',
        enum: ['fixed', 'lts', 'rolling'],
        description: 'Filter by release channel.',
      },
      form: {
        type: 'string',
        enum: [...COMPUTER_FORMS],
        description: "Only releases offering this form ('desktop' or 'server').",
      },
    },
    additionalProperties: false,
  },
  handler: (args): McpToolResult => {
    const parsed = listDistrosArgs.safeParse(args ?? {});
    if (!parsed.success) {
      return { ok: false, code: -32602, message: `Invalid arguments: ${parsed.error.issues[0]?.message ?? 'bad input'}` };
    }
    const { distro, channel, form } = parsed.data;
    const releases = DISTRO_RELEASES.filter(
      (r) =>
        (distro === undefined || r.distro === distro) &&
        (channel === undefined || r.channel === channel) &&
        (form === undefined || r.forms.includes(form))
    ).map((r) => ({
      id: r.id,
      distro: r.distro,
      distroName: DISTROS[r.distro].name,
      os: r.os,
      version: r.version,
      channel: r.channel,
      releasedAt: r.releasedAt ?? null,
      supportEndsAt: r.supportEndsAt ?? null,
      forms: r.forms,
    }));
    return { ok: true, data: { releases, total: releases.length } };
  },
};

// ---------------------------------------------------------------------------
// Tool 3 — list_sizes: workstation size tiers + the two forms.
// ---------------------------------------------------------------------------
const listSizesTool: McpTool = {
  name: 'list_sizes',
  description:
    'List the deskl.ink workstation size tiers (RAM / vCPU / disk) and the two computer forms ' +
    '(graphical desktop vs headless server). Takes no arguments. Read-only.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  handler: (): McpToolResult => ({
    ok: true,
    data: {
      sizes: DESKTOP_SIZE_IDS.map((id) => {
        const s = DESKTOP_SIZES[id];
        return { id: s.id, name: s.friendlyName, ramGiB: s.ramGiB, vcpu: s.vcpu, diskGB: s.diskGB };
      }),
      forms: COMPUTER_FORMS.map((id) => ({
        id: COMPUTER_FORM_SPECS[id].id,
        name: COMPUTER_FORM_SPECS[id].name,
        tagline: COMPUTER_FORM_SPECS[id].tagline,
      })),
    },
  }),
};

// ---------------------------------------------------------------------------
// Tool 4 — estimate_hourly_cost: read-only infra-cost estimate for a size.
// ---------------------------------------------------------------------------
const estimateArgs = z.object({ size: z.enum(DESKTOP_SIZE_IDS) }).strict();

const estimateTool: McpTool = {
  name: 'estimate_hourly_cost',
  description:
    "Estimate the approximate Cloudflare infrastructure cost PER HOUR of running a given " +
    "workstation `size` ('everyday' | 'developer' | 'power' | 'heavy'). Returns a low (idle, " +
    'memory+disk only) and high (full active CPU) USD range. These are provider infra rates — ' +
    'an ESTIMATE, not a customer price or invoice. Read-only; runs no desktop.',
  inputSchema: {
    type: 'object',
    properties: {
      size: {
        type: 'string',
        enum: [...DESKTOP_SIZE_IDS],
        description: 'Workstation size tier to estimate.',
      },
    },
    required: ['size'],
    additionalProperties: false,
  },
  handler: (args): McpToolResult => {
    const parsed = estimateArgs.safeParse(args ?? {});
    if (!parsed.success) {
      return { ok: false, code: -32602, message: 'Invalid arguments: `size` must be one of ' + DESKTOP_SIZE_IDS.join(', ') };
    }
    const s = DESKTOP_SIZES[parsed.data.size];
    const baselineUsdPerHour = usd(
      s.ramGiB * CF_CONTAINER_RATES.memoryUsdPerGiBHour + s.diskGB * CF_CONTAINER_RATES.diskUsdPerGBHour
    );
    const fullCpuUsdPerHour = usd(baselineUsdPerHour + s.vcpu * CF_CONTAINER_RATES.cpuUsdPerVcpuHour);
    return {
      ok: true,
      data: {
        size: s.id,
        name: s.friendlyName,
        ramGiB: s.ramGiB,
        vcpu: s.vcpu,
        diskGB: s.diskGB,
        estimatedUsdPerHour: { low: baselineUsdPerHour, high: fullCpuUsdPerHour },
        note: 'Provider infrastructure estimate only — not a customer price or metered invoice.',
        source: CF_CONTAINER_RATES.source,
      },
    };
  },
};

/** The deskl.ink public MCP app: `POST /mcp` + `GET /.well-known/mcp.json`. */
export const publicMcp = createMcpWorker({
  serverName: 'deskl.ink',
  serverVersion: '1.0.0',
  description:
    'Public MCP server for deskl.ink — browser-accessible Linux workstations for humans and AI agents.',
  endpoint: 'https://deskl.ink/mcp',
  instructions:
    'Call deskl_info for an overview. Use list_distros and list_sizes to see what Linux ' +
    'workstations can be created, and estimate_hourly_cost for a size. All tools are read-only; ' +
    'creating/operating a workstation happens in the authenticated app at https://deskl.ink.',
  tools: [infoTool, listDistrosTool, listSizesTool, estimateTool],
});

export default publicMcp;

// Narrow unused-type guards so the import list documents the domain shapes we rely on.
export type { ComputerForm, DesktopSizeId, DistroId };
