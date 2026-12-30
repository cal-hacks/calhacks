"""Whether the agents process is really working, for the web server's /health.

They are two processes on one machine. The agents touch a file after every good
poll of the database; /health checks that their port answers (they crashed
otherwise) and that the last good poll is recent (hung, or can't reach the
database otherwise).
"""

import asyncio
import tempfile
import time
from pathlib import Path

# Making a plan can hold up polling for a minute or two; this is well past that.
STALE_SECONDS = 300


def _file(port: int) -> Path:
    return Path(tempfile.gettempdir()) / f"waggle-agents-{port}.beat"


def beat(port: int) -> None:
    _file(port).touch()


async def problem(port: int) -> str | None:
    """What's wrong with the agents, or None if they're fine."""
    try:
        _, writer = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", port), 2)
        writer.close()
    except (OSError, TimeoutError):
        return "not running"
    try:
        age = time.time() - _file(port).stat().st_mtime
    except FileNotFoundError:
        return "starting"
    return "stuck" if age > STALE_SECONDS else None
