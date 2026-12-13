"""Run with Hermes Agent and its MCP extra installed, after npm run build:cli."""
import json
import os
from importlib.metadata import version
from pathlib import Path
import subprocess
import tempfile
import sys
import re

ROOT = Path(__file__).resolve().parents[1]


def probe(tmp):
    home = Path(tmp)
    for name in list(os.environ):
        if name.startswith(("HERMES_", "CORTEXDB_")):
            del os.environ[name]
    os.environ.update(HERMES_HOME=tmp, HOME=tmp, USERPROFILE=tmp)
    os.chdir(tmp)
    database = home / "test memory.db"
    config = subprocess.check_output([
        "node", str(ROOT / "dist/cli.js"), "mcp-config", "--target", "hermes",
        "--db", str(database),
    ])
    command = json.loads(config)["mcp_servers"]["cortexdb"]["command"]
    if not Path(command).is_absolute() or not Path(command).is_file():
        raise RuntimeError("Hermes requires a local Node executable for offline startup")
    with (home / "config.yaml").open("xb") as stream:
        stream.write(config)

    from tools.registry import registry
    try:
        from tools.mcp import discover_mcp_tools, shutdown_mcp_servers
    except ModuleNotFoundError as exc:
        if exc.name != "tools.mcp":
            raise
        from tools.mcp_tool import discover_mcp_tools, shutdown_mcp_servers

    print("Hermes", version("hermes-agent"), "MCP", version("mcp"))
    try:
        names = discover_mcp_tools()
        print(len(names), "tools discovered")

        def call(name, **args):
            key, = [n for n in names if n.endswith("_" + name)]
            result = registry.dispatch(key, args)
            return result if isinstance(result, str) else json.dumps(result)

        fact = "The quartz notebook uses an amber clasp."
        result = call("memory_write", content=fact)
        if fact not in result or not database.is_file():
            raise RuntimeError(result)
        first = re.search(r"mem_[a-f0-9-]{36}", result)[0]
        other = call("memory_write", content="The notebook supplier ships amber clasps.")
        second = re.search(r"mem_[a-f0-9-]{36}", other)[0]
        if first == second:
            raise RuntimeError("Expected distinct memories")
        checks = [
            ("memory_link", {"from": second, "to": first, "kind": "SUPPORTS"}, "the edge was created"),
            ("memory_context", {"query": "quartz notebook"}, fact),
            ("memory_history", {"id": first}, fact),
            ("memory_feedback", {"node_ids": [first], "outcome": "success"}, "activity raised"),
            ("memory_verify", {"action": "Read the notebook index"}, "verdict"),
            ("memory_manage", {"op": "stats"}, "nodes"),
        ]
        for name, args, marker in checks:
            value = call(name, **args)
            if marker not in value:
                raise RuntimeError(f"{name}: {value}")
        result = call("memory_search", query="quartz notebook")
        if fact not in result:
            raise RuntimeError(result)
        print("Hermes registry: eight tools, nine calls passed")
    finally:
        shutdown_mcp_servers()


if __name__ == "__main__":
    if os.environ.get("CORTEXDB_HERMES_TEST_ROOT") and sys.argv[1:] == ["--child"]:
        probe(os.environ["CORTEXDB_HERMES_TEST_ROOT"])
    else:
        with tempfile.TemporaryDirectory(prefix="cortex-hermes-") as tmp:
            subprocess.run([sys.executable, "-B", str(Path(__file__).resolve()), "--child"],
                           env={**os.environ, "CORTEXDB_HERMES_TEST_ROOT": tmp},
                           timeout=90, check=True)
