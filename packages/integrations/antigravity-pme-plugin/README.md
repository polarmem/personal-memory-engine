# Personal Memory Engine (PME) Antigravity Plugin

Global Antigravity plugin providing:
1. **Automatic Pre-Turn Memory Recall (`PreInvocation` hook)**: Retrieves relevant memories from PME on the first invocation of each user turn and injects them inside a `<pme_memory_context>` data fence.
2. **Automatic Asynchronous Chat Sync (`Stop` hook)**: Incrementally extracts clean user and assistant dialogue turns from `transcript.jsonl`, redacts sensitive credentials locally, and uploads them asynchronously to PME (`/api/v1/data/import-episodes`) without blocking Antigravity.
3. **8 Scoped MCP Memory Tools (`mcp_config.json`)**: Connects to PME's Streamable HTTP `/mcp` server via `scripts/pme_mcp_bridge.py` using a least-privilege Personal Access Token (omitting `memory:delete`).

## Configuration

Store your PME endpoint and Personal Access Token in `.pme-secret.json` at the plugin root (never commit to Git):

```json
{
  "baseUrl": "https://pme.<your-subdomain>.workers.dev",
  "token": "pme_your_scoped_pat_here",
  "enabled": true
}
```
