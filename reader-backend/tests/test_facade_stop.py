"""The facade as the process a deployment runs: SIGTERM ends it although a Reader holds an event stream open, inside the
ten seconds a container gets before it is killed."""
import asyncio
import json
import os
import pathlib
import signal
import socket
import subprocess
import sys
import time

import httpx
from facade_interop import StubDriver

from mecon_reader_backend.app import COOKIE, PREFIX

HERE = pathlib.Path(__file__).resolve().parent
WORLDS = HERE.parents[1] / "contracts" / "reader-api" / "v1" / "cases" / "worlds.json"
CONTAINER_STOP_S = 10


def test_sigterm_ends_the_facade_although_an_event_stream_is_open(tmp_path):
    asyncio.run(_stop_with_a_stream(tmp_path))


async def _stop_with_a_stream(tmp_path):
    driver = StubDriver(tmp_path)
    world = json.loads(WORLDS.read_text(encoding="utf-8"))["worlds"]["two-fleets"]
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    async with driver.case("two-fleets", world) as at:
        cookie = f"{COOKIE}={await driver.sign_in('alice')}"
        proc = subprocess.Popen(
            [sys.executable, "-m", "mecon_reader_backend", "--core-url", at.core_url, "--lookup-url", at.lookup_url,
             "--token-file", str(at.token_file), "--port", str(port)],
            env={**os.environ, "PYTHONPATH": str(HERE.parent / "src")}, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL)
        try:
            async with httpx.AsyncClient(base_url=f"http://127.0.0.1:{port}", timeout=30, trust_env=False) as http:
                for _ in range(300):
                    try:
                        await http.get(PREFIX + "/session")
                        break
                    except httpx.ConnectError:
                        assert proc.poll() is None
                        await asyncio.sleep(0.1)
                async with http.stream("GET", PREFIX + "/events", headers={"Cookie": cookie}) as stream:
                    assert stream.status_code == 200
                    chunks = stream.aiter_bytes()  # kept: httpx closes the connection when its iterator is collected
                    assert await anext(chunks)
                    asked = time.monotonic()
                    proc.send_signal(signal.SIGTERM)
                    await asyncio.to_thread(proc.wait, 30)
                    assert time.monotonic() - asked < CONTAINER_STOP_S
        finally:
            proc.kill()
            proc.wait()
