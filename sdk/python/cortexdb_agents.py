"""Optional OpenAI Agents SDK MCP connection factories; no model or API call is made."""
from __future__ import annotations

from pathlib import Path
import shutil
from urllib.parse import urlsplit

from agents.mcp import MCPServerStdio, MCPServerStreamableHttp


def stdio_memory(cli: str | Path, database: str | Path, *, node: str = "node",
                 read_only: bool = True) -> MCPServerStdio:
    """Use a compiled CortexDB CLI, with absolute paths and explicit write opt-in.

    The caller owns the returned async context manager. This basic local
    connection does not forward arbitrary CortexDB settings or credentials.
    """
    executable = shutil.which(node)
    if not executable:
        raise ValueError("Node executable not found")
    cli_path = Path(cli).expanduser().resolve(strict=True)
    if not cli_path.is_file():
        raise ValueError("Expected the compiled CortexDB CLI file")
    if not str(database).strip():
        raise ValueError("Database path must not be empty")
    db = Path(database).expanduser().resolve()
    if read_only and not db.is_file():
        raise ValueError("Read-only mode requires an existing database")
    return MCPServerStdio(
        name="CortexDB local",
        params={"command": str(Path(executable).resolve()),
                "args": [str(cli_path), "mcp", "--db", str(db)],
                "env": {"CORTEXDB_PATH": str(db), "CORTEXDB_TOOL_PROFILE": "core",
                        "CORTEXDB_READ_ONLY": "1" if read_only else "0",
                        "CORTEXDB_NEURAL": "0"}},
        cache_tools_list=False, max_retry_attempts=0, client_session_timeout_seconds=20,
    )


def http_memory(url: str, *, token: str | None = None) -> MCPServerStreamableHttp:
    """Connect to a CortexDB MCP endpoint; permissions are enforced by the server.

    Bearer credentials are kept in headers. Require HTTPS except for local
    loopback; never accept credentials in URLs. Do not retry mutations implicitly.
    """
    if any(c.isspace() for c in url):
        raise ValueError("Invalid MCP endpoint URL")
    parsed = urlsplit(url)
    loopback = parsed.hostname in {"127.0.0.1", "::1", "localhost"}
    if (not parsed.hostname or parsed.username is not None or parsed.password is not None
            or parsed.fragment or parsed.query or not parsed.path
            or parsed.scheme not in {"http", "https"}
            or (parsed.scheme == "http" and not loopback)):
        raise ValueError("Use an HTTPS MCP endpoint, or loopback HTTP, without URL credentials or query")
    if not loopback and token is None:
        raise ValueError("Remote MCP connections require an explicit bearer token")
    if token is not None and (not token or any(c.isspace() for c in token)):
        raise ValueError("Invalid bearer token")
    headers = {"Authorization": "Bearer " + token} if token else {}
    return MCPServerStreamableHttp(
        name="CortexDB HTTP", params={"url": url, "headers": headers},
        cache_tools_list=False, max_retry_attempts=0, client_session_timeout_seconds=20,
    )
