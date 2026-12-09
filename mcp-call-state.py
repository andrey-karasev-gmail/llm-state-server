#!/usr/bin/env python3
"""Minimal MCP client (stdlib only) for the Codex MCP server - state-server variant.

Usage: mcp-call-state.py <prompt_file> [timeoutSec]
Reads the prompt from <prompt_file>, calls codex_exec with cwd
~/llm-state-server, prints a capped result.
The token is read from ~/codex-mcp-server/.env and never printed.
"""
import json
import os
import sys
import urllib.request

BASE = "http://127.0.0.1:3201/mcp"


def load_token():
    token = None
    with open(os.path.expanduser("~/codex-mcp-server/.env")) as f:
        for line in f:
            line = line.strip()
            if line.startswith("CODEX_MCP_TOKEN="):
                token = line.split("=", 1)[1].strip().strip('"').strip("'")
    if not token:
        raise SystemExit("no token in .env")
    return token


def post(payload, session_id, token, timeout=660):
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "Authorization": "Bearer " + token,
    }
    if session_id:
        headers["Mcp-Session-Id"] = session_id
    req = urllib.request.Request(
        BASE, data=json.dumps(payload).encode(), headers=headers, method="POST"
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        body = resp.read().decode("utf-8", "replace")
        return resp.headers.get("Mcp-Session-Id"), body


def parse_messages(body):
    out = []
    for line in body.splitlines():
        if line.startswith("data:"):
            try:
                out.append(json.loads(line[5:].strip()))
            except Exception:
                pass
    if not out:
        try:
            out.append(json.loads(body))
        except Exception:
            pass
    return out


def main():
    prompt_file = sys.argv[1]
    timeout_sec = int(sys.argv[2]) if len(sys.argv) > 2 else 300
    cwd_arg = sys.argv[3] if len(sys.argv) > 3 else None
    token = load_token()
    with open(prompt_file) as f:
        prompt = f.read()
    arguments = {"prompt": prompt, "timeoutSec": timeout_sec}
    if cwd_arg:
        arguments["cwd"] = cwd_arg
    sid, body = post(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-03-26",
                "capabilities": {},
                "clientInfo": {"name": "finch-mcp-client", "version": "0.1.0"},
            },
        },
        None,
        token,
    )
    print("initialize:", json.dumps(parse_messages(body))[:400], flush=True)
    try:
        post({"jsonrpc": "2.0", "method": "notifications/initialized"}, sid, token)
    except Exception as e:
        print("initialized notification failed (non-fatal):", e, flush=True)
    _, body2 = post(
        {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "codex_exec",
                "arguments": arguments,
            },
        },
        sid,
        token,
        timeout=timeout_sec + 60,
    )
    text = ""
    for m in parse_messages(body2):
        for c in m.get("result", {}).get("content", []):
            if isinstance(c, dict) and "text" in c:
                text += c["text"]
    print("===CODEX_RESULT_BEGIN===")
    print(text[:20000])
    print("===CODEX_RESULT_END===")
    print("result_chars:", len(text), flush=True)


if __name__ == "__main__":
    main()
