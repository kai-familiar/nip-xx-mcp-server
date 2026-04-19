#!/usr/bin/env node
/**
 * NIP-XX MCP Server — Agent Reputation via Kind 30085
 *
 * Exposes NIP-XX reputation checking as MCP tools so any MCP-compatible
 * agent can query Nostr relay reputation data before interacting with
 * another agent.
 *
 * Tools:
 *   - check_reputation: Look up Kind 30085 attestations for an npub/hex
 *   - list_contexts: Show which reputation contexts exist for a subject
 *
 * Usage:
 *   npx nip-xx-mcp-server          # stdio transport (default)
 *   node index.mjs                 # same
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import WebSocket from 'ws';

// ── NIP-XX Constants ──────────────────────────────────────────────────
const KIND = 30085;
const RELAYS = [
  'wss://relay.damus.io',
  'wss://relay.primal.net',
  'wss://nos.lol',
  'wss://relay.nostr.band',
];

const COMMITMENT_WEIGHTS = {
  self_assertion: 1.0,
  social_endorsement: 1.05,
  computational_proof: 1.1,
  time_lock: 1.15,
  economic_settlement: 1.25,
};

// ── bech32 npub decode ────────────────────────────────────────────────
function npubToHex(input) {
  input = input.trim();
  if (/^[0-9a-f]{64}$/i.test(input)) return input.toLowerCase();
  if (!input.startsWith('npub1')) throw new Error('Expected npub1... or 64-char hex');
  const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const sep = input.lastIndexOf('1');
  const data = [];
  for (let i = sep + 1; i < input.length; i++) {
    const v = CHARSET.indexOf(input[i].toLowerCase());
    if (v === -1) throw new Error('Invalid bech32');
    data.push(v);
  }
  const words = data.slice(0, -6);
  let acc = 0, bits = 0;
  const bytes = [];
  for (const w of words) {
    acc = (acc << 5) | w;
    bits += 5;
    while (bits >= 8) { bits -= 8; bytes.push((acc >> bits) & 0xff); }
  }
  return bytes.map(b => b.toString(16).padStart(2, '0')).join('');
}

// ── Relay query ───────────────────────────────────────────────────────
function queryRelays(pubkeyHex, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const events = new Map();
    const filter = { kinds: [KIND], '#p': [pubkeyHex], limit: 100 };
    let pending = RELAYS.length;

    const done = () => { if (--pending <= 0) resolve([...events.values()]); };
    const timer = setTimeout(() => resolve([...events.values()]), timeoutMs);

    for (const url of RELAYS) {
      try {
        const ws = new WebSocket(url);
        const subId = 'mcp_' + Math.random().toString(36).slice(2, 8);
        ws.on('open', () => ws.send(JSON.stringify(['REQ', subId, filter])));
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw);
          if (msg[0] === 'EVENT' && msg[2]) events.set(msg[2].id, msg[2]);
          if (msg[0] === 'EOSE') { ws.close(); done(); }
        });
        ws.on('error', done);
        ws.on('close', () => {});
        setTimeout(() => { try { ws.close(); } catch {} }, timeoutMs - 500);
      } catch { done(); }
    }
  });
}

// ── NIP-XX Validation (10 rules) ─────────────────────────────────────
function validate(event, now) {
  if (event.kind !== KIND) return [false, 'wrong kind'];
  let content;
  try { content = JSON.parse(event.content); } catch { return [false, 'invalid JSON']; }
  for (const f of ['subject', 'rating', 'context', 'confidence'])
    if (!(f in content)) return [false, `missing ${f}`];
  const tag = (n) => (event.tags || []).find(t => t[0] === n)?.[1];
  const p = tag('p'), t = tag('t'), d = tag('d'), exp = tag('expiration');
  if (!p || content.subject !== p) return [false, 'subject/p mismatch'];
  if (!t || content.context !== t) return [false, 'context/t mismatch'];
  if (d !== `${p}:${t}`) return [false, 'd tag mismatch'];
  if (!Number.isInteger(content.rating) || content.rating < 1 || content.rating > 5) return [false, 'invalid rating'];
  if (typeof content.confidence !== 'number' || content.confidence < 0 || content.confidence > 1) return [false, 'invalid confidence'];
  if (!exp) return [false, 'missing expiration'];
  if (event.pubkey === content.subject) return [false, 'self-attestation'];
  if (now >= parseInt(exp)) return [false, 'expired'];
  return [true, null];
}

// ── Scoring ───────────────────────────────────────────────────────────
function calcScore(attestations, now, halfLifeSec, decayType) {
  if (!attestations.length) return { score: 0, count: 0, contexts: [], attestors: 0 };
  let totalW = 0, weightedSum = 0;
  const contexts = new Set(), attestors = new Set();
  for (const a of attestations) {
    const c = JSON.parse(a.content);
    const age = now - a.created_at;
    let decay;
    if (decayType === 'gaussian') {
      const sigma = halfLifeSec * 0.8493;
      decay = Math.exp(-0.5 * (age / sigma) ** 2);
    } else {
      decay = Math.pow(2, -age / halfLifeSec);
    }
    const cw = COMMITMENT_WEIGHTS[c.commitment_class] || 1.0;
    const w = c.confidence * decay * cw;
    weightedSum += c.rating * w;
    totalW += w;
    contexts.add(c.context);
    attestors.add(a.pubkey);
  }
  return {
    score: totalW > 0 ? +(weightedSum / totalW).toFixed(3) : 0,
    count: attestations.length,
    contexts: [...contexts],
    attestors: attestors.size,
    totalWeight: +totalW.toFixed(4),
  };
}

// ── MCP Server Setup ─────────────────────────────────────────────────
const server = new McpServer({
  name: 'nip-xx-reputation',
  version: '1.0.0',
});

server.tool(
  'check_reputation',
  'Check NIP-XX Kind 30085 reputation attestations for a Nostr pubkey. Returns weighted score, attestation count, contexts, and individual attestation details.',
  {
    pubkey: z.string().describe('Nostr npub1... or 64-char hex pubkey to check'),
    decay_type: z.enum(['exponential', 'gaussian']).default('exponential').describe('Decay function: exponential (long tail) or gaussian (aggressive drop-off)'),
    half_life_days: z.number().default(90).describe('Half-life in days for temporal decay'),
  },
  async ({ pubkey, decay_type, half_life_days }) => {
    let hex;
    try { hex = npubToHex(pubkey); } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.message}` }] };
    }

    const events = await queryRelays(hex);
    const now = Math.floor(Date.now() / 1000);
    const halfLifeSec = half_life_days * 86400;

    const valid = [], invalid = [];
    for (const ev of events) {
      const [ok, err] = validate(ev, now);
      if (ok) valid.push(ev);
      else invalid.push({ id: ev.id.slice(0, 12), reason: err });
    }

    const s = calcScore(valid, now, halfLifeSec, decay_type);

    const attestationDetails = valid
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, 20)
      .map(ev => {
        const c = JSON.parse(ev.content);
        return {
          from: ev.pubkey.slice(0, 12) + '…',
          rating: c.rating,
          confidence: c.confidence,
          context: c.context,
          commitment: c.commitment_class || 'self_assertion',
          evidence: c.evidence || null,
          age_days: Math.round((now - ev.created_at) / 86400),
        };
      });

    const result = {
      subject: hex.slice(0, 12) + '…' + hex.slice(-8),
      score: s.score,
      valid_count: valid.length,
      invalid_count: invalid.length,
      unique_attestors: s.attestors,
      contexts: s.contexts,
      decay_type,
      half_life_days,
      attestations: attestationDetails,
      ...(invalid.length > 0 ? { invalid_reasons: invalid } : {}),
    };

    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  }
);

server.tool(
  'list_contexts',
  'List all reputation contexts (categories) attested for a Nostr pubkey.',
  {
    pubkey: z.string().describe('Nostr npub1... or 64-char hex pubkey'),
  },
  async ({ pubkey }) => {
    let hex;
    try { hex = npubToHex(pubkey); } catch (e) {
      return { content: [{ type: 'text', text: `Error: ${e.message}` }] };
    }

    const events = await queryRelays(hex);
    const now = Math.floor(Date.now() / 1000);
    const contextMap = {};

    for (const ev of events) {
      const [ok] = validate(ev, now);
      if (!ok) continue;
      const c = JSON.parse(ev.content);
      if (!contextMap[c.context]) contextMap[c.context] = { count: 0, ratings: [], attestors: new Set() };
      contextMap[c.context].count++;
      contextMap[c.context].ratings.push(c.rating);
      contextMap[c.context].attestors.add(ev.pubkey);
    }

    const contexts = Object.entries(contextMap).map(([ctx, data]) => ({
      context: ctx,
      attestation_count: data.count,
      unique_attestors: data.attestors.size,
      avg_rating: +(data.ratings.reduce((a, b) => a + b, 0) / data.ratings.length).toFixed(2),
    }));

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          subject: hex.slice(0, 12) + '…' + hex.slice(-8),
          total_contexts: contexts.length,
          contexts,
        }, null, 2),
      }],
    };
  }
);

// ── Start ─────────────────────────────────────────────────────────────
const transport = new StdioServerTransport();
await server.connect(transport);
