"""Actual OpenAI Agents SDK discovery, stdio, HTTP and scoped access; no model."""
import asyncio
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import tempfile

# This fixture has no external requests; do not route its loopback through
# a workstation or CI proxy, and prevent trace export before importing agents.
for key in list(os.environ):
    if key.lower() in {"http_proxy", "https_proxy", "all_proxy", "no_proxy"}:
        os.environ.pop(key)
os.environ["OPENAI_AGENTS_DISABLE_TRACING"] = "1"

from agents import Agent, RunContextWrapper, set_tracing_disabled
from cortexdb_agents import stdio_memory, http_memory
from importlib.metadata import version

ROOT = Path(__file__).resolve().parents[2]
CLI = ROOT / "dist/cli.js"
set_tracing_disabled(True)


async def data(server, name, arguments, *, error=False):
    result = await server.call_tool(name, arguments)
    assert bool(result.is_error) == error, result
    assert len(result.content) == 1 and result.content[0].type == "text", result
    return json.loads(result.content[0].text)


async def discover(server):
    agent = Agent(name="Offline fixture", mcp_servers=[server])
    return {tool.name for tool in await agent.get_all_tools(RunContextWrapper(context=None))}


async def local(root):
    db = root / "unicode 数据" / "fixture store.db"
    db.parent.mkdir()
    try:
        stdio_memory(CLI, db)
    except ValueError:
        pass
    else:
        raise AssertionError("read-only opened missing DB")
    args = {"content":"Synthetic cobalt observatory fixture", "request_id":"agents-fixture", "topic":"sdk"}
    async with stdio_memory(CLI, db, read_only=False) as server:
        assert len(await discover(server)) == 8
        receipt = await data(server, "memory_write", args)
        assert receipt["id"]
    async with stdio_memory(CLI, db, read_only=False) as server:
        assert receipt == await data(server, "memory_write", args)
    async with stdio_memory(CLI, db) as server:
        names = await discover(server)
        assert "memory_search" in names and "memory_write" not in names
        found = await data(server, "memory_search", {"query":"cobalt observatory","topic":"sdk"})
        assert any(hit["id"] == receipt["id"] for hit in found["ranked"])
        await data(server, "memory_write", args, error=True)


async def http(root):
    writer, reader, separate = [secrets.token_urlsafe(32) for _ in range(3)]
    def grant(role, token):
        return {"role":role,"sha256":hashlib.sha256(token.encode()).hexdigest()}
    config = root / "tenancy.json"
    config.write_text(json.dumps({"root":"stores", "auditLog":"audit.jsonl","projects":[
        {"tenant":"fixture","project":"alpha","tokens":[grant("writer",writer),grant("reader",reader)]},
        {"tenant":"fixture","project":"beta","tokens":[grant("reader",separate)]}
    ]}), encoding="utf-8")
    env = {k:v for k,v in os.environ.items() if k in ("PATH","SystemRoot","SYSTEMROOT","WINDIR","HOME","USERPROFILE","TMPDIR","TMP","TEMP")}
    env.update(CORTEXDB_HTTP_PORT="0",CORTEXDB_HTTP_HOST="127.0.0.1",CORTEXDB_TENANCY_FILE=str(config),
               CORTEXDB_TOOL_PROFILE="core",CORTEXDB_NEURAL="0")
    proc = await asyncio.create_subprocess_exec("node",str(CLI),"mcp",cwd=root,env=env,
                                               stdout=asyncio.subprocess.DEVNULL,stderr=asyncio.subprocess.PIPE)
    try:
        async with asyncio.timeout(25):
            while True:
                line = await proc.stderr.readline()
                assert line, "MCP process exited before readiness"
                match = re.search(rb"http://127\.0\.0\.1:\d+/mcp",line)
                if match:
                    url = match.group().decode()
                    break
        args = {"content":"Synthetic amber telescope scope","request_id":"http-fixture","topic":"sdk"}
        async with http_memory(url,token=writer) as server:
            assert "memory_write" in await discover(server)
            receipt = await data(server,"memory_write",args)
            assert receipt == await data(server,"memory_write",args)
        for token, expected in [(reader,True),(separate,False)]:
            async with http_memory(url,token=token) as server:
                names = await discover(server)
                assert "memory_search" in names and "memory_write" not in names
                found = await data(server,"memory_search",{"query":"amber telescope","topic":"sdk"})
                assert any(hit["id"] == receipt["id"] for hit in found["ranked"]) == expected
                await data(server,"memory_write",args,error=True)
        try:
            async with http_memory(url,token="invalid") as server:
                await discover(server)
        except Exception:
            pass
        else:
            raise AssertionError("invalid bearer unexpectedly discovered tools")
    finally:
        proc.terminate()
        try:
            await asyncio.wait_for(proc.wait(),timeout=10)
        except TimeoutError:
            proc.kill()
            await proc.wait()


async def main():
    for url in ["http://example.org/mcp","https://user:secret@example.org/mcp","https://example.org/mcp?token=secret"]:
        try:
            http_memory(url,token="test")
        except ValueError:
            pass
        else:
            raise AssertionError("unsafe endpoint allowed")
    with tempfile.TemporaryDirectory(prefix="cortex-openai-agents-") as directory:
        root=Path(directory)
        await local(root)
        await http(root)
    print(json.dumps({"agents":version("openai-agents"),"mcp":version("mcp"),"stdio":True,"http":True,
                      "read_only":True,"idempotent_replay":True,"project_isolation":True,"invalid_token_denied":True,
                      "model_calls":0}))


if __name__ == "__main__":
    asyncio.run(main())
