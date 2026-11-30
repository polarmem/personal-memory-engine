#!/usr/bin/env python3
"""
Zero-dependency Stdio <-> Streamable HTTP (2025-03-26) MCP Bridge for Personal Memory Engine (PME).
Reads Bearer PAT from `.pme-secret.json` (or PME_BASE_URL / PME_MCP_TOKEN env vars) and relays
newline-delimited JSON-RPC 2.0 frames cleanly between an MCP stdio host and PME's HTTPS `/mcp`.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

PLUGIN_ROOT = Path(__file__).resolve().parent.parent
SECRET_FILE = PLUGIN_ROOT / ".pme-secret.json"


def load_config() -> tuple[str, str]:
    base_url = os.environ.get("PME_BASE_URL", "").strip()
    token = os.environ.get("PME_MCP_TOKEN", "").strip()
    if SECRET_FILE.exists():
        cfg = json.loads(SECRET_FILE.read_text(encoding="utf-8"))
        base_url = base_url or str(cfg.get("baseUrl", "")).strip()
        token = token or str(cfg.get("token", "")).strip()
    if not base_url or not token:
        raise RuntimeError("Missing PME baseUrl or PAT token in .pme-secret.json / env")
    return base_url.rstrip("/"), token


def send_stdout(obj: dict) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def forward_rpc(endpoint: str, token: str, payload: dict) -> dict | None:
    req = urllib.request.Request(
        endpoint,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
            "Accept": "application/json",
            "MCP-Protocol-Version": "2025-03-26",
            "User-Agent": "PME-MCP-Stdio-Bridge/1.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=45) as resp:
            if resp.status == 202:
                return None
            raw = resp.read().decode("utf-8", errors="replace").strip()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", errors="replace").strip()
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict) and ("error" in parsed or "result" in parsed):
                return parsed
        except json.JSONDecodeError:
            pass
        if "id" in payload:
            return {
                "jsonrpc": "2.0",
                "id": payload["id"],
                "error": {"code": -32000, "message": f"PME HTTP {e.code}: {raw[:200]}"},
            }
        return None
    except Exception as exc:
        if "id" in payload:
            return {
                "jsonrpc": "2.0",
                "id": payload["id"],
                "error": {"code": -32000, "message": f"PME bridge transport error: {exc}"},
            }
        return None


def main() -> None:
    try:
        base_url, token = load_config()
    except Exception as exc:
        sys.stderr.write(f"[pme-mcp-bridge] {exc}\n")
        sys.exit(1)

    endpoint = f"{base_url}/mcp"
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            send_stdout({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}})
            continue

        if not isinstance(msg, dict):
            continue

        resp = forward_rpc(endpoint, token, msg)
        if resp is not None and "id" in msg:
            send_stdout(resp)


if __name__ == "__main__":
    main()
