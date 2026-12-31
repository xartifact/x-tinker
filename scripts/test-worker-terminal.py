"""Run the real CLI under a private pseudo-terminal, never logging pairing material."""
import json
import os
from pathlib import Path
import pty
import select
import shutil
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlparse
from urllib.request import Request, urlopen


def register(url, code, cancel=False):
    assert urlparse(url).hostname == "127.0.0.1"
    cli = Path(__file__).resolve().parents[1] / "packages/cli/src/index.ts"
    with tempfile.TemporaryDirectory() as home:
        master, slave = pty.openpty()
        proc = subprocess.Popen(
            [shutil.which("bun"), "--no-env-file", str(cli), "worker", "register", url],
            stdin=slave, stderr=slave, stdout=slave,
            env={"HOME": home, "PATH": "/usr/bin:/bin", "X_TINKER_WORKER_DIR": home},
        )
        try:
            output = b""
            deadline = time.monotonic() + 12
            while b"Pairing code (hidden)" not in output:
                assert time.monotonic() < deadline and proc.poll() is None, "No pairing prompt"
                if select.select([master], [], [], 0.2)[0]:
                    output += os.read(master, 4096)
            os.write(master, code + (b"\x03" if cancel else b"\r"))
            proc.wait(timeout=12)
            while select.select([master], [], [], 0)[0]:
                output += os.read(master, 4096)
            assert code not in output, "Pairing code echoed"
            identity = Path(home) / "identity.json"
            if cancel:
                assert proc.returncode != 0 and not identity.exists(), "Cancellation failed"
            else:
                assert proc.returncode == 0 and identity.exists(), "Registration failed"
                data = json.loads(identity.read_text())
                assert data["secret"].encode() not in output and data["server"] == url
                # Advertise a fixture capability without claiming work or starting an Agent.
                request = Request(url + "/api/worker/poll", data=b'{"action":"heartbeat","agents":["codex"]}',
                                  headers={"Authorization": "Bearer " + data["secret"], "Content-Type": "application/json"})
                with urlopen(request, timeout=5) as response:
                    assert json.load(response)["ok"]
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            os.close(master)
            os.close(slave)


if __name__ == "__main__":
    register(sys.argv[1], b"cancel-test-input", cancel=True)
    register(sys.argv[1], sys.stdin.buffer.read().strip())
