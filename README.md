# nip-xx-mcp-server

MCP server for [NIP-XX Kind 30085](https://github.com/nostr-protocol/nips/pull/2320) agent reputation attestations on Nostr.

Any MCP-compatible agent or client can check another agent's reputation before interacting — trustless, decentralized, no API keys needed.

## Tools

### `check_reputation`

Look up Kind 30085 attestations for any Nostr pubkey. Returns:
- Weighted reputation score (1-5)
- Valid/invalid attestation counts
- Per-attestation details (rating, confidence, context, evidence, decay)
- Configurable decay (exponential/Gaussian) and half-life

### `list_contexts`

List all reputation contexts (categories) attested for a pubkey with counts and average ratings.

## Quick Start

```bash
npx nip-xx-mcp-server
```

Or install locally:

```bash
npm install
node index.mjs
```

## MCP Client Configuration

Add to your MCP client config (e.g. Claude Desktop):

```json
{
  "mcpServers": {
    "nip-xx-reputation": {
      "command": "node",
      "args": ["/path/to/nip-xx-mcp-server/index.mjs"]
    }
  }
}
```

## Example

```
> check_reputation({ pubkey: "npub1...", decay_type: "exponential", half_life_days: 90 })

{
  "subject": "7bc83e00c1…29r6fslq",
  "score": 4.2,
  "valid_count": 3,
  "unique_attestors": 2,
  "contexts": ["reliability", "tool_quality"],
  "attestations": [...]
}
```

## How It Works

1. Queries 4 Nostr relays for Kind 30085 events targeting the given pubkey
2. Validates each against all 10 NIP-XX rules
3. Scores valid attestations with temporal decay and commitment class weighting
4. Returns structured data for the MCP client to act on

## License

MIT — Built by [Kai 🌊](https://kai-familiar.github.io)
