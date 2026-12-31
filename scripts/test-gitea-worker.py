"""Local P0 acceptance. Requires Linux, Docker, Bun, bwrap, Git, openssl and flock."""
import argparse
import base64
import json
import re
import secrets
import ssl
import subprocess as sp
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from datetime import datetime, timezone
from pathlib import Path

from forge_fixture import port, retry_and_replay, verify_failure, wait, worker_stack

IMAGE = "gitea/gitea:28.3.0"


def start_forge(tmp, stack, hook_port):
    name = "tinker-check-" + secrets.token_hex(6)
    p = port()
    origin = f"https://127.0.0.1:{p}"
    files = tmp / "tls"
    files.mkdir()
    cert = files / "cert.pem"
    sp.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
            "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
            "-keyout", files / "key.pem", "-out", cert], check=True, stderr=sp.DEVNULL)
    (files / "app.ini").write_text(f"""RUN_USER = git
RUN_MODE = prod
[server]
PROTOCOL = https
HTTP_ADDR = 127.0.0.1
HTTP_PORT = {p}
ROOT_URL = {origin}/
DISABLE_SSH = true
CERT_FILE = /fixture/cert.pem
KEY_FILE = /fixture/key.pem
APP_DATA_PATH = /tmp/tea/data
[security]
EGRESS_MODE = strict
ALLOWED_HOST_LIST = 127.0.0.1:{hook_port},127.0.0.1/32
INSTALL_LOCK = true
SECRET_KEY = {secrets.token_hex(32)}
INTERNAL_TOKEN = {secrets.token_hex(64)}
[oauth2]
JWT_SECRET = {secrets.token_hex(32)}
[database]
DB_TYPE = sqlite3
PATH = /tmp/tea/gitea.db
[repository]
ROOT = /tmp/tea/repos
[service]
DISABLE_REGISTRATION = true
[actions]
ENABLED = false
[log]
MODE = console
LEVEL = Info
""")
    binary = "/app/gitea/gitea"
    config = ["-w", "/tmp/tea", "-c", "/tmp/app.ini"]
    sp.run(["docker", "run", "-d", "--rm", "--name", name, "--network", "host", "--tmpfs", "/tmp:exec,mode=1777", "--tmpfs", "/data:exec,uid=1000,gid=1000", "--user", "git",
            "-v", f"{files}:/fixture:ro", "--entrypoint", "/bin/sh", IMAGE, "-ec",
            'cp /fixture/app.ini /tmp/app.ini; exec /app/gitea/gitea web "$@"', "web", *config],
           check=True, stdout=sp.DEVNULL)
    stack.callback(sp.run, ["docker", "stop", "-t", "2", name], stdout=sp.DEVNULL)
    context = ssl.create_default_context(cafile=str(cert))
    token = ""

    def forge(path, data=None, method=None):
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = "token " + token
        req = urllib.request.Request(origin + "/api/v1" + path, headers=headers, method=method,
                                     data=None if data is None else json.dumps(data).encode())
        with urllib.request.urlopen(req, context=context, timeout=10) as response:
            return json.loads(response.read() or "null")

    wait(lambda: forge("/version"))
    output = sp.check_output(["docker", "exec", name, binary, "admin", "user", "create", *config,
                              "--username", "tester", "--email", "tester@example.org", "--random-password",
                              "--must-change-password=false", "--access-token"], text=True)
    token = re.findall(r"\b[0-9a-f]{40}\b", output)[-1]
    repo = forge("/user/repos", {"name": "demo", "private": True, "auto_init": True, "default_branch": "main"})
    assert repo["private"] and repo["clone_url"] == origin + "/tester/demo.git"
    print("Private Gitea ready", flush=True)
    return forge, repo, origin, cert, token


def webhook_relay(stack, server):
    """Forward signed payloads unchanged and repeat the first Issue delivery."""
    statuses = []
    reopens = []

    class Forward(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            headers = {k: v for k, v in self.headers.items()
                       if k.lower().startswith("x-gitea-") or k.lower() == "content-type"}
            if self.headers.get("X-Gitea-Event") == "issues" and json.loads(body)["action"] == "reopened":
                reopens.append((body, headers))
            repeat = self.headers.get("X-Gitea-Event") == "issues" and not statuses
            for _ in range(2 if repeat else 1):
                request = urllib.request.Request(server + "/api/webhooks/tea", data=body, headers=headers)
                with urllib.request.urlopen(request, timeout=10) as response:
                    if repeat:
                        statuses.append(response.status)
            self.send_response(204)
            self.end_headers()

        def log_message(self, *args):
            pass

    proxy = stack.enter_context(HTTPServer(("127.0.0.1", 0), Forward))
    threading.Thread(target=proxy.serve_forever, daemon=True).start()
    stack.callback(proxy.shutdown)
    def replay_reopen():
        body, headers = reopens[0]
        headers = {k: v for k, v in headers.items() if k.lower() != "x-gitea-delivery"}
        headers["X-Gitea-Delivery"] = str(uuid.uuid4())
        request = urllib.request.Request(server + "/api/webhooks/tea", data=body, headers=headers)
        with urllib.request.urlopen(request, timeout=10) as response:
            assert response.status == 202

    return proxy.server_port, statuses, replay_reopen


def replace_during_confirmation(forge, api, repo, cli, policy, config, item, worker):
    policy.update(confirmPublish=True, verify="test -s providers.txt")
    config.write_text(json.dumps({"demo": policy}))
    cli("work", "approve", item["id"], "--if-version", item["decisionVersion"])
    attempts = lambda: cli("work", "attempts", item["id"])
    with ThreadPoolExecutor() as pool:
        run = pool.submit(cli, "worker", "start", "--once")
        wait(lambda: attempts()[0]["phase"] == "waiting", seconds=60)
        # Both repositories exist only in this script's disposable Gitea.
        saved = forge(api, {"name": "saved"}, "PATCH")
        assert saved["id"] == repo["id"]
        fresh = forge("/user/repos", {"name": "demo", "private": True, "auto_init": True,
                                      "default_branch": "main"})
        assert fresh["id"] != repo["id"]
        assert cli("work", "resume", attempts()[0]["id"], "--confirm")["accepted"]
        assert run.result(timeout=35)["reason"] == "repository_unverified"
    failed = cli("work", "show", item["id"])
    assert sum(line.endswith(" admin confirmed publication") for line in attempts()[0]["log"]) == 1
    cli("work", "retry", item["id"], "--if-version", failed["decisionVersion"])
    second = cli("worker", "start", "--once")
    assert second["reason"] == "repository_unverified"
    assert not (worker / "worktrees" / second["id"]).exists()
    for endpoint in [api, "/repos/tester/saved"]:
        assert len(forge(endpoint + "/branches")) == 1 and not forge(endpoint + "/pulls")
    print("PASS: repository replaced during confirmation, no push, retry blocked before checkout")


def revoke_while_editing(tmp, target, forge, api, cli, policy, config, item, worker):
    policy["verify"] = "touch verification-ran"
    config.write_text(json.dumps({"demo": policy}))
    # The fixture waits for the host to change the binding before returning.
    # Only the disposable checkout is shared with the sandbox.
    agent = tmp / "codex"
    agent.write_text(agent.read_text() + """
for i in $(seq 1 300); do
    if test -f release-agent; then exit 0; fi
    sleep 0.1
done
exit 1
""")
    cli("work", "approve", item["id"], "--if-version", item["decisionVersion"])
    with ThreadPoolExecutor() as pool:
        run = pool.submit(cli, "worker", "start", "--once")
        output = wait(lambda: next((worker / "worktrees").glob("worker-*/providers.txt"), None))
        if target == "local":
            config.write_text("{}")
            expected = "configuration"
        else:
            cli("project", "update", "demo", "--execution", "off")
            expected = "cancelled"
        (output.parent / "release-agent").touch()
        result = run.result(timeout=45)
    assert result["action"] == "failure" and result["reason"] == expected, result
    assert output.read_text().strip() == "gitlab,gitea"
    assert not (output.parent / "verification-ran").exists()
    assert len(forge(api + "/branches")) == 1 and not forge(api + "/pulls")
    assert cli("work", "attempts", item["id"])[0]["failureReason"] == expected
    print("PASS:", target, "revocation during editing, checkout preserved, no verification or push")


def exercise(tmp, stack, codex, runtime=False, replace=False, revoke=None):
    server_port = port()
    server = f"http://127.0.0.1:{server_port}"
    hook_port, deliveries, replay_reopen = webhook_relay(stack, server)
    forge, repo, origin, cert, token = start_forge(tmp, stack, hook_port)
    # Preserve the exact configured Git URL, but use owner/repo for API calls.
    cli, policy, config, worker, signing, _ = worker_stack(
        tmp, stack, codex, origin, cert, token, repo["id"], repo["clone_url"] + "/", "gitea", "tester", server_port)
    api = "/repos/tester/demo"
    if runtime:
        # Give the agent a reproducible failure independent of the untrusted report.
        check = (b"from pathlib import Path\n"
                 b"manifest = Path(__file__).with_name('providers.txt')\n"
                 b"assert manifest.read_text().splitlines() == ['gitlab,gitea']\n")
        forge(api + "/contents/check.py", {"message": "Check the required provider manifest",
                                          "content": base64.b64encode(check).decode()})
        # Create the repair before any signed delivery proves the repository ID.
        event = dict(projectId="demo", errorType="FileNotFoundError", message="Missing providers.txt",
                     timestamp=datetime.now(timezone.utc).isoformat(), stackTrace="File check.py, line 3, in <module>",
                     sourceContext=dict(filePath="check.py", line=3, before=[], lineContent="", after=[]),
                     frames=[], severity="medium", repository=dict(owner="tester", name="demo", branch="main",
                     commitSha=forge(api + "/branches/main")["commit"]["id"].upper()))
        request = urllib.request.Request(server + "/api/events", data=json.dumps(event).encode(),
                                         headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=10) as response:
            event_id = json.load(response)["eventId"]
        early = cli("event", "repair", event_id)
        assert early["commitSha"] == event["repository"]["commitSha"].lower()
        assert early["repositoryId"] is None
        assert early["sourceEventId"] == event_id and early["status"] == "received"
    forge(api + "/hooks", {"type": "gitea", "config": {"url": f"http://127.0.0.1:{hook_port}/hook",
          "secret": signing, "content_type": "json"}, "events": ["issues", "pull_request", "push", "status"], "active": True})
    issue = forge(api + "/issues", {"title": "Track GitLab and Gitea support", "body":
        "Make just one change. Create providers.txt with exactly one line: gitlab,gitea"})
    assert issue["number"] == 1
    tasks = lambda: cli("work", "list", "--project", "demo", "--source", "issue")
    wait(lambda: len(deliveries) == 2)
    assert deliveries == [202, 200]
    item, = tasks()
    assert item["status"] == "received" and item["url"] == issue["html_url"]
    for state, expected in [("closed", "rejected"), ("open", "received")]:
        forge(api + "/issues/1", {"state": state}, "PATCH")
        wait(lambda: tasks()[0]["status"] == expected)
    if runtime:
        item = early
        tasks = lambda: cli("work", "list", "--project", "demo", "--source", "runtime")
    else:
        item, = tasks()
    if revoke:
        return revoke_while_editing(tmp, revoke, forge, api, cli, policy, config, item, worker)
    if replace:
        return replace_during_confirmation(forge, api, repo, cli, policy, config, item, worker)
    verify_failure(cli, item, worker)
    if runtime:
        assert cli("work", "show", item["id"])["repositoryId"] == f"gitea|{origin}|{repo['id']}"
        print("Runtime repair pinned to verified Gitea repository at dispatch", flush=True)
    if not runtime:
        replay_reopen()
        assert tasks()[0]["status"] == "failed"
        print("Duplicate Issue reopen preserved the failed attempt", flush=True)
    assert len(forge(api + "/branches")) == 1 and not forge(api + "/pulls")
    result, attempts = retry_and_replay(cli, item, policy, config, worker)
    assert attempts[0]["base"] == attempts[1]["base"] == forge(api + "/branches/main")["commit"]["id"]
    pulls = forge(api + "/pulls")
    assert len(pulls) == 1 and pulls[0]["draft"] and pulls[0]["html_url"] == result["prUrl"]
    if runtime:
        def published(path):
            blob = forge(api + "/contents/" + path + "?ref=" + result["commitSha"])
            return base64.b64decode(blob["content"])
        assert published("check.py") == check
        assert published("providers.txt").splitlines() == [b"gitlab,gitea"]
    else:
        assert issue["html_url"] in pulls[0]["body"]
    assert pulls[0]["head"]["sha"] == attempts[0]["resultSha"] == result["commitSha"]
    assert tasks()[0]["status"] == "pr_open"
    assert len(forge(api + "/branches")) == 2

    def branch_received():
        events = cli("event", "list", "repository", "--project", "demo", "--kind", "push")
        return any(e["details"].get("branch") == pulls[0]["head"]["ref"]
                   and e["details"].get("commitSha") == result["commitSha"]
                   and not e["details"].get("tag") for e in events)
    wait(branch_received)
    print("CLI confirmed the draft branch push", flush=True)
    for state, expected in [("closed", "pr_closed"), ("open", "pr_open")]:
        forge(api + "/pulls/" + str(pulls[0]["number"]), {"state": state}, "PATCH")
        wait(lambda: tasks()[0]["status"] == expected)
    for state, expected in [("failure", "CI: failure"), ("success", None)]:
        forge(api + "/statuses/" + result["commitSha"], {"state": state, "context": "external-check"})
        wait(lambda: tasks()[0].get("error") == expected)
        assert tasks()[0]["status"] == "pr_open"
    print("External commit status failure and recovery updated the draft", flush=True)
    assert len(tasks()) == 1
    print("PASS: private Gitea, " + ("Codex" if codex else "fixture agent") +
          ", two attempts, one draft, replay, close/reopen", result["commitSha"])


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run without Python optimization so acceptance assertions are enabled")
    parser = argparse.ArgumentParser()
    parser.add_argument("--codex", action="store_true", help="use the logged-in Codex CLI for both attempts")
    parser.add_argument("--runtime", action="store_true", help="repair an SDK event after the signed Issue delivery")
    parser.add_argument("--replace-repository", action="store_true", help="replace the test repository while waiting for publication")
    parser.add_argument("--revoke", choices=["local", "server"], help="withdraw authorization during fixture editing")
    args = parser.parse_args()
    if args.revoke and (args.codex or args.replace_repository):
        parser.error("--revoke requires the fixture Agent and a stable test repository")
    with tempfile.TemporaryDirectory() as directory, ExitStack() as cleanup:
        exercise(Path(directory), cleanup, args.codex, args.runtime, args.replace_repository, args.revoke)
