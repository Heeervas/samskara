/**
 * Zero-dependency MCP server for Samskara (stdio, newline-delimited JSON-RPC 2.0).
 * Exposes global -> profile -> project memory tools using the same store as the CLI.
 * Set SAMSK_ALLOW_PROJECT=0 on shared servers to
 * restrict MCP access strictly to global + profile scopes.
 */
import { createInterface } from 'node:readline';
import { fail } from './cards.mjs';
import {
  addCard,
  contextIndex,
  contextMemory,
  getCard,
  getCards,
  healthMemory,
  listProfiles,
  searchMemory,
  updateCard,
} from './store.mjs';

const SERVER_NAME = 'samsk';
const SERVER_VERSION = '0.4.0';
const SUPPORTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const TOOLS = [
  {
    name: 'samsk_context',
    description:
      'Return the bounded <memory> context block (global -> profile -> project). Run at session start before assuming. Defaults to mode=index (one title line per active card, budget 8000); read cards in full with samsk_get or pass mode=full.',
    inputSchema: {
      type: 'object',
      properties: {
        profile: { type: 'string', description: 'Optional profile slug (e.g. default or builder).' },
        project: { type: 'string', description: 'Optional project directory (when project scope is enabled).' },
        budget: {
          type: 'integer',
          minimum: 128,
          maximum: 32000,
          description: 'Token budget (default 8000 in index mode, 1500 in full mode).',
        },
        mode: {
          type: 'string',
          enum: ['full', 'index'],
          description: 'index (default): one title line per active card, pinned first. full: full rules.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'samsk_search',
    description:
      'Search memory cards across global -> profile -> project using multi-term BM25 ranking by default (or regex=true). Search before adding.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords (BM25 default) or regex pattern when regex=true.' },
        scope: { type: 'string', enum: ['global', 'profile', 'project', 'file', 'all'] },
        profile: { type: 'string', description: 'Optional profile slug.' },
        project: { type: 'string', description: 'Optional project directory.' },
        kind: { type: 'string', enum: ['decision', 'fact', 'lesson', 'trait'] },
        regex: { type: 'boolean', description: 'Set true to treat query as a regular expression.' },
        all: { type: 'boolean', description: 'Include archived, retracted and superseded cards.' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'samsk_get',
    description:
      'Fetch memory cards by ID (full, or short as the index prints it) with their title, dates and linked neighbour cards. One id returns one card; several return a list.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Card ID (e.g. m-d1da627c314ef8c8 or m-d1da627c).' },
        ids: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Several card IDs.' },
        profile: { type: 'string' },
        project: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'samsk_add',
    description:
      'Add a self-managed memory card (one concise line). Deduplicates exact active matches in the same scope.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['decision', 'fact', 'lesson', 'trait'] },
        scope: { type: 'string', enum: ['global', 'profile', 'project', 'file'] },
        rule: { type: 'string', description: 'One concise, self-contained line (<=600 chars, no |).' },
        title: {
          type: 'string',
          description: 'Short title for the index (<=80 chars, no | or -->). Defaults to the rule when it fits; required otherwise.',
        },
        profile: { type: 'string', description: 'Required when scope=profile.' },
        target: { type: 'string', description: 'Required when scope=file (project-relative path).' },
        source: { type: 'string', description: 'Provenance (e.g. user 2026-11-25 or session note).' },
        links: { type: 'array', items: { type: 'string' }, description: 'Related card IDs.' },
        always: { type: 'boolean', description: 'Include in always-on context block.' },
        author: { type: 'string', description: 'Who is writing (agent or bot name); recorded in history as a claim.' },
        create_profile: {
          type: 'boolean',
          description: 'Confirm that a new profile name is intended (required when it resembles an existing profile).',
        },
        project: { type: 'string' },
      },
      required: ['kind', 'scope', 'rule'],
      additionalProperties: false,
    },
  },
  {
    name: 'samsk_update',
    description: 'Update an existing card or mark it archived, retracted, or superseded by a newer card ID.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        rule: { type: 'string' },
        title: { type: 'string', description: 'New short title (<=80 chars, no | or -->).' },
        status: { type: 'string', enum: ['active', 'archived', 'retracted'] },
        superseded_by: { type: 'string', description: 'Newer card ID replacing this card.' },
        source: { type: 'string' },
        links: { type: 'array', items: { type: 'string' } },
        always: { type: 'boolean' },
        author: { type: 'string', description: 'Who is writing; recorded in history as a claim.' },
        profile: { type: 'string' },
        project: { type: 'string' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'samsk_health',
    description:
      'Check memory health: card counts by scope/kind, exact & near duplicates, broken links, stale facts (>stale_days), and malformed lines.',
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['global', 'profile', 'project', 'file', 'all'] },
        profile: { type: 'string' },
        project: { type: 'string' },
        stale_days: { type: 'integer', minimum: 1, maximum: 3650 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'samsk_profiles',
    description: 'List known profile slugs discovered from agent .md definitions and profile memory directories.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

function toolResult(payload, isError = false) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

const TOOL_HANDLERS = {
  samsk_context: async (a, opts) => {
    const contextOpts = { ...opts, ...(a.budget !== undefined ? { budget: a.budget } : {}) };
    const res = a.mode === 'full' ? await contextMemory(contextOpts) : await contextIndex(contextOpts);
    return res.text;
  },

  samsk_search: (a, opts) =>
    searchMemory(a.query, {
      ...opts,
      ...(a.scope ? { scope: a.scope } : {}),
      ...(a.kind ? { kind: a.kind } : {}),
      ...(a.regex ? { regex: true } : {}),
      ...(a.all ? { all: true } : {}),
      ...(a.limit !== undefined ? { limit: a.limit } : {}),
    }),

  samsk_get: (a, opts) => {
    const ids = [...(a.id !== undefined ? [a.id] : []), ...(a.ids ?? [])];

    if (!ids.length) {
      fail('samsk_get needs id or ids');
    }

    return ids.length === 1 ? getCard(ids[0], opts) : getCards(ids, opts);
  },

  samsk_add: (a, opts) =>
    addCard(
      {
        kind: a.kind,
        scope: a.scope,
        rule: a.rule,
        title: a.title,
        profile: a.profile,
        target: a.target,
        source: a.source,
        links: a.links,
        always: a.always,
      },
      opts,
    ),

  samsk_update: (a, opts) =>
    updateCard(
      a.id,
      {
        rule: a.rule,
        title: a.title,
        status: a.status,
        supersededBy: a.superseded_by,
        source: a.source,
        links: a.links,
        always: a.always,
      },
      opts,
    ),

  samsk_health: (a, opts) =>
    healthMemory({
      ...opts,
      ...(a.scope ? { scope: a.scope } : {}),
      ...(a.stale_days !== undefined ? { staleDays: a.stale_days } : {}),
    }),

  samsk_profiles: (a, opts) => listProfiles(opts),
};

function toolOptions(a, baseOpts) {
  return {
    ...baseOpts,
    ...(a.profile ? { profile: a.profile } : {}),
    ...(a.project ? { project: a.project } : {}),
    ...(typeof a.author === 'string' && a.author.trim() ? { author: a.author } : {}),
    ...(a.create_profile === true ? { createProfile: true } : {}),
    via: 'mcp',
  };
}

/** Clients often fill optional fields with blanks: "", [""], 0 and null count as absent. */
function isPlaceholder(value) {
  if (value === '' || value === 0 || value === null) {
    return true;
  }

  return Array.isArray(value) && value.length > 0 && value.every((item) => item === '');
}

function withoutPlaceholders(args) {
  return Object.fromEntries(Object.entries(args).filter(([, value]) => !isPlaceholder(value)));
}

const TYPE_NAMES = { string: 'a string', integer: 'an integer', boolean: 'true or false', array: 'a list of strings' };

const TYPE_CHECKS = {
  string: (value) => typeof value === 'string',
  integer: (value) => Number.isSafeInteger(value),
  boolean: (value) => typeof value === 'boolean',
  array: (value) => Array.isArray(value) && value.every((item) => typeof item === 'string'),
};

/** Why `value` does not fit its schema entry, or undefined when it does. */
function valueProblem(spec, value) {
  if (!TYPE_CHECKS[spec.type](value)) {
    return `must be ${TYPE_NAMES[spec.type]}`;
  }

  if (spec.enum && !spec.enum.includes(value)) {
    return `must be one of ${spec.enum.join(', ')}`;
  }

  if ((spec.minimum !== undefined && value < spec.minimum) || (spec.maximum !== undefined && value > spec.maximum)) {
    return `must be between ${spec.minimum} and ${spec.maximum}`;
  }

  if (spec.maxItems !== undefined && value.length > spec.maxItems) {
    return `may hold at most ${spec.maxItems} items`;
  }

  return undefined;
}

/** Checks arguments against the tool's input schema: known names, types, enums, ranges, required. */
function checkArguments(tool, args) {
  const { properties, required = [] } = tool.inputSchema;

  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) {
      fail(`${tool.name}: unknown argument ${key}`);
    }

    const problem = valueProblem(properties[key], value);

    if (problem) {
      fail(`${tool.name}: ${key} ${problem}`);
    }
  }

  for (const key of required.filter((name) => args[name] === undefined)) {
    fail(`${tool.name}: missing required argument ${key}`);
  }
}

async function dispatchTool(name, args, baseOpts) {
  if (!Object.hasOwn(TOOL_HANDLERS, name)) {
    throw Object.assign(new Error(`Unknown tool: ${name}`), { rpcCode: -32602 });
  }

  const a = withoutPlaceholders(args && typeof args === 'object' ? args : {});
  checkArguments(TOOLS.find((tool) => tool.name === name), a);

  return toolResult(await TOOL_HANDLERS[name](a, toolOptions(a, baseOpts)));
}

export async function handleRpcMessage(msg, baseOpts = {}) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return {
      jsonrpc: '2.0',
      id: msg?.id ?? null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  const isNotification = msg.id === undefined;

  if (msg.method === 'notifications/initialized' || msg.method === 'notifications/cancelled') {
    return null;
  }

  if (msg.method === 'initialize') {
    const requested = msg.params?.protocolVersion;
    const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
    return isNotification
      ? null
      : {
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          },
        };
  }

  if (msg.method === 'ping') {
    return isNotification ? null : { jsonrpc: '2.0', id: msg.id, result: {} };
  }

  if (msg.method === 'tools/list') {
    return isNotification ? null : { jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } };
  }

  if (msg.method === 'tools/call') {
    if (isNotification) {
      return null;
    }

    const toolName = msg.params?.name;

    if (typeof toolName !== 'string') {
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'Missing tool name' } };
    }

    try {
      const result = await dispatchTool(toolName, msg.params?.arguments, baseOpts);
      return { jsonrpc: '2.0', id: msg.id, result };
    } catch (error) {
      if (error && typeof error.rpcCode === 'number') {
        return { jsonrpc: '2.0', id: msg.id, error: { code: error.rpcCode, message: error.message } };
      }

      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: toolResult(error instanceof Error ? error.message : String(error), true),
      };
    }
  }

  return isNotification
    ? null
    : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
}

export async function runMcpServer(baseOpts = {}) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

  for await (const rawLine of rl) {
    const line = rawLine.trim();

    if (!line) {
      continue;
    }

    let parsed;

    try {
      parsed = JSON.parse(line);
    } catch {
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
      );
      continue;
    }

    const response = await handleRpcMessage(parsed, baseOpts);

    if (response !== null) {
      process.stdout.write(`${JSON.stringify(response)}\n`);
    }
  }
}
