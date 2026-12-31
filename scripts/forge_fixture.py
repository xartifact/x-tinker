"""Local P0 acceptance. Requires Linux, Docker, Bun, bwrap, Git, openssl and flock."""
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
import uuid
import json
import os
import secrets
import socket
import subprocess as sp
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def port():
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        return listener.getsockname()[1]


def wait(check, seconds=30):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            result = check()
            if result:
                return result
        except (OSError, urllib.error.URLError):
            pass
        time.sleep(.4)
    raise RuntimeError("Timeout waiting for " + check.__name__)


def worker_stack(tmp, stack, codex, origin, cert, token, repository_id, remote,
                 provider, git_user, server_port, host="127.0.0.1"):
    server = f"http://127.0.0.1:{server_port}"
    connection = {"gitea": "tea", "gitlab": "lab"}[provider]
    admin, signing = secrets.token_hex(32), secrets.token_hex(32)
    bindings = [dict(id=connection, provider=provider, instanceUrl=origin, secretEnv="TEST_HOOK",
                     repositories=[dict(projectId="demo", repositoryId=str(repository_id))])]
    common = {k: os.environ[k] for k in ("PATH", "HOME", "LANG") if k in os.environ}
    service = dict(common, CONFIG_ROOT=str(tmp), DB_DIR=str(tmp / "db"), X_TINKER_ADMIN_TOKEN=admin,
                   PORT=str(server_port), X_TINKER_HOST=host, X_TINKER_LOOPBACK="1", TEST_HOOK=signing,
                   X_TINKER_WEBHOOK_CONNECTIONS=json.dumps(bindings))
    log = stack.enter_context((tmp / "server.log").open("w"))
    proc = sp.Popen(["bun", "apps/server/src/index.ts"], cwd=ROOT, env=service, stdout=log, stderr=log)
    stack.callback(proc.wait)
    stack.callback(proc.terminate)

    def healthy():
        with urllib.request.urlopen(server + "/health", timeout=2) as response:
            return response.status == 200
    wait(healthy)

    worker = tmp / "worker"
    client = dict(common, X_TINKER_URL=server, X_TINKER_ADMIN_TOKEN=admin)
    node = dict(common, X_TINKER_WORKER_DIR=str(worker), X_TINKER_GIT_LOCAL_HOST=origin.split("//")[1],
                X_TINKER_GIT_LOCAL_TOKEN=token, NODE_EXTRA_CA_CERTS=str(cert), GIT_SSL_CAINFO=str(cert),
                X_TINKER_JOB_TIMEOUT_MS="150000", NO_PROXY="127.0.0.1")
    if not codex:
        (tmp / "codex").write_text("#!/bin/sh\nif [ \"$1\" != exec ]; then echo fixture; exit 0; fi\ncat >/dev/null\necho gitlab,gitea > providers.txt\n")
        (tmp / "codex").chmod(0o700)
        (tmp / "auth").write_text("{}")
        node.update(PATH=str(tmp) + ":" + common["PATH"], X_TINKER_CODEX_AUTH=str(tmp / "auth"))

    def cli(*args, stdin=None):
        data = sp.check_output(["bun", "packages/cli/src/index.ts", *args], text=True, cwd=ROOT,
                               env=node if args[0] == "worker" and args[1] in ("register", "probe", "start", "workspaces") else client, input=stdin, timeout=180)
        return json.loads(data) if data.strip() else None

    unused = cli("worker", "pair", "unused")
    assert cli("worker", "discard", unused["id"], "--confirm")["accepted"]
    pair = cli("worker", "pair", "integration")
    pending, = cli("worker", "pending")
    assert pending["id"] == pair["id"] and set(pending) == {"name", "id", "expiresAt"}
    cli("worker", "register", server, stdin=pair["code"])
    assert not cli("worker", "pending")
    assert "codex" in cli("worker", "probe")["agents"]
    policy = dict(remote=remote, provider=provider, credential="LOCAL", gitUser=git_user,
                  agents=["codex"], publish=True, verify="exit 1")
    config = worker / "projects.json"
    config.write_text(json.dumps({"demo": policy}))
    # Registration advertised an empty policy. Send the new policy before binding
    # the project, while this isolated server has no claimable work.
    assert not cli("worker", "start", "--once")
    registered, = cli("worker", "list")
    assert registered["id"] == pair["id"] and "codex" in registered["agents"]
    assert not {"digest", "secret", "code"}.intersection(registered)
    cli("project", "create", "demo", "--name", "Demo", "--remote", remote)
    selected = cli("project", "update", "demo", "--execution", "worker", "--worker-id", registered["id"],
                   "--agent", "codex")
    assert selected["executionMode"] == "worker" and selected["worker"] == {"id": pair["id"], "agent": "codex"}
    callback = f"http://{host}:{server_port}/api/webhooks/{connection}"
    return cli, policy, config, worker, signing, callback


def verify_failure(cli, item, worker):
    before_approval = cli("worker", "start", "--once")
    assert not before_approval and not cli("work", "attempts", item["id"])
    cli("work", "approve", item["id"], "--if-version", item["decisionVersion"])
    run = cli("worker", "start", "--once")
    print("First attempt:", run["action"], run.get("reason"), flush=True)
    assert run["reason"] == "verify"
    assert (worker / "worktrees" / run["id"] / "providers.txt").is_file()


def retry_and_replay(cli, item, policy, config, worker):
    policy["verify"] = 'test "$(cat providers.txt)" = gitlab,gitea'
    config.write_text(json.dumps({"demo": policy}))
    failed = cli("work", "show", item["id"])
    cli("work", "retry", item["id"], "--if-version", failed["decisionVersion"])
    result = cli("worker", "start", "--once")
    print("Second attempt:", result["action"], flush=True)
    assert result["action"] == "success"
    # A conflicting replay must not authorize cleanup or replace the saved SHA.
    identity = json.loads((worker / "identity.json").read_text())
    conflict = dict(result, commitSha="0" * 40)
    request = urllib.request.Request(identity["server"] + "/api/worker/poll", data=json.dumps(conflict).encode(),
                                     headers={"Content-Type": "application/json",
                                              "Authorization": "Bearer " + identity["secret"]})
    try:
        with urllib.request.urlopen(request, timeout=10):
            raise AssertionError("conflicting replay accepted")
    except urllib.error.HTTPError as error:
        assert error.code == 409 and "conflicts" in json.load(error)["error"]
    # Exercise the CLI's lost-ack path by replaying the identical saved result.
    (worker / "result.json").write_text(json.dumps(result))
    replay = cli("worker", "start", "--once")
    assert replay == result
    attempts = cli("work", "attempts", item["id"])
    assert len(attempts) == 2 and attempts[1]["failureReason"] == "verify"
    assert attempts[0]["resultSha"] == result["commitSha"]
    assert attempts[0]["prUrl"] == result["prUrl"]
    # Simulate a recovered disk snapshot containing only the publication journal.
    journal = worker / "publication.json"
    journal.write_text(json.dumps(dict(id=result["id"], itemId=item["id"], projectId="demo",
                                      remote=policy["remote"], provider=policy["provider"],
                                      branch="main", agent="codex", commitSha=result["commitSha"])))
    pending = worker / "result.json"
    pending.write_text(json.dumps(conflict))
    previous = journal.read_bytes()
    try:
        cli("worker", "start", "--once")
    except sp.CalledProcessError as exc:
        assert exc.returncode == 1
    else:
        raise AssertionError("Worker accepted conflicting recovery records")
    assert journal.read_bytes() == previous and json.loads(pending.read_text()) == conflict
    pending.unlink()  # Restore the original journal-only fixture.
    assert cli("worker", "start", "--once") == result
    assert not journal.exists() and not (worker / "result.json").exists()
    assert (worker / "worktrees" / attempts[1]["id"] / "providers.txt").is_file()
    assert any(row["id"] == attempts[1]["id"] and row["linked"] for row in cli("worker", "workspaces"))
    print("Conflicting replay rejected, original SHA and failed worktree preserved", flush=True)
    return result, attempts


def webhook_relay(stack, callback, provider, host="127.0.0.1"):
    """Exercise rejection, first receipt and duplicate using one real Issue body."""
    statuses = []
    reopens = []
    lab = provider == "gitlab"
    signature = "x-gitlab-token" if lab else "x-gitea-signature"

    def forward(body, headers):
        request = urllib.request.Request(callback, data=body, headers=headers)
        try:
            with urllib.request.urlopen(request, timeout=10) as response:
                return response.status
        except urllib.error.HTTPError as error:
            error.close()
            return error.code

    class Forward(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            headers = {k.lower(): v for k, v in self.headers.items()
                       if k.lower().startswith("x-" + provider + "-")
                       or k.lower() in ("content-type", "idempotency-key")}
            issue = headers.get("x-" + provider + "-event") == ("Issue Hook" if lab else "issues")
            if issue and not lab and json.loads(body)["action"] == "reopened":
                reopens.append((body, headers))
            if issue and not statuses:
                invalid = "0" * len(headers[signature])
                statuses.append(forward(body, {**headers, signature: invalid}))
                statuses.append(forward(body, headers))
                statuses.append(forward(body, headers))
                print(provider, "invalid, first, duplicate", statuses, flush=True)
                status = statuses[1]
            else:
                status = forward(body, headers)
            self.send_response(status)
            self.end_headers()

        def log_message(self, *args):
            pass

    proxy = stack.enter_context(HTTPServer((host, 0), Forward))
    threading.Thread(target=proxy.serve_forever, daemon=True).start()
    stack.callback(proxy.shutdown)

    def replay_reopen():
        body, headers = reopens[0]
        assert forward(body, {**headers, "x-gitea-delivery": str(uuid.uuid4())}) == 202

    return proxy.server_port, statuses, replay_reopen
