"""Exercise an isolated Compose stack on a random loopback port. Requires Docker Compose v2+."""

import argparse
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import urllib.error
import urllib.request
import uuid


ROOT = Path(__file__).resolve().parents[1]
providers = {"github": "github.com", "gitlab": "lab.example.org", "gitea": "tea.example.org"}


def exercise(base, admin, keys, key_file, *, seed=False, previous=None):
    def request(path, data, headers, expected=200):
        raw = json.dumps(data).encode()
        req = urllib.request.Request(base + path, data=raw, headers={"Content-Type": "application/json", **headers})
        try:
            response = urllib.request.urlopen(req, timeout=15)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            if response.status != expected:
                raise RuntimeError(f"{path} expected {expected}, got {response.status}")
            return response.read()

    def rpc(name, data):
        return json.loads(request("/trpc/" + name, data, {"Authorization": "Bearer " + admin}))["result"]["data"]

    def query(name):
        req = urllib.request.Request(base + "/trpc/" + name, headers={"Authorization": "Bearer " + admin})
        with urllib.request.urlopen(req, timeout=10) as response:
            return json.load(response)["result"]["data"]

    def github_connection():
        return next(c for c in query("projects.connections") if c["projectId"] == "github")

    if not seed:
        assert query("credentials.list")["managed"]
        token = secrets.token_hex(32)
        saved = rpc("credentials.save", {"name": "fixture", "host": "github.com", "projects": [],
                                         "expiresAt": None, "source": {"kind": "managed", "token": token}})
        inventory = query("credentials.list")
        assert inventory["entries"][0]["id"] == saved["id"]
        assert token not in json.dumps(inventory)
        rpc("credentials.revoke", saved)
        assert not query("credentials.list")["entries"]
        print("Mounted master key enabled managed credential save and revoke", flush=True)
        node = rpc("workers.pair", {"name": "compose-test"})
        worker = json.loads(request("/api/worker/pair", {}, {"Authorization": "Bearer " + node["code"]}))

    def poll(action, expected=200, **fields):
        return json.loads(request("/api/worker/poll", dict(action=action, **fields),
                                  {"Authorization": "Bearer " + worker["secret"]}, expected))

    def webhook(provider, name, payload, delivery, *, key=None, status=202):
        secret = keys[provider] if key is None else key
        mac = hmac.new(secret.encode(), json.dumps(payload).encode(), hashlib.sha256).hexdigest()
        headers = {
            "github": {"X-GitHub-Event": name, "X-GitHub-Delivery": delivery, "X-Hub-Signature-256": "sha256=" + mac},
            "gitlab": {"X-Gitlab-Event": name, "Idempotency-Key": delivery, "X-Gitlab-Token": secret},
            "gitea": {"X-Gitea-Event": name, "X-Gitea-Delivery": delivery, "X-Gitea-Signature": mac},
        }
        request("/api/webhooks/" + provider, payload, headers[provider], status)

    if not seed:
        poll("heartbeat", agents=["codex"])
    for provider, host in providers.items():
        url = "https://" + host + "/team/demo"
        project = {"id": provider, "name": provider, "repo": {"remote": url + ".git", "projectPath": ""}}
        if not seed:
            project.update(executionMode="worker", worker={"id": node["id"], "agent": "codex"})
        migrated = previous is not None and provider == "github"
        if migrated:
            item, = query("work.list?input=%7B%7D")
            assert item["id"] == previous and item["status"] == "received"
            assert github_connection()["verifiedAt"] is None
            rpc("projects.update", {"id": provider, "executionMode": "worker", "worker": project["worker"]})
        else:
            rpc("projects.create", project)
        issue = {"id": 42, "number": 1, "title": "test", "html_url": url + "/issues/1"}
        event = {"action": "opened", "issue": issue, "repository": {
            "id": 17, "full_name": "team/demo", "default_branch": "main", "html_url": url}}
        if provider == "gitlab":
            event = {"project": {"id": 17, "path_with_namespace": "team/demo", "web_url": url,
                                 "default_branch": "main"},
                     "object_attributes": {"action": "open", "id": 42, "iid": 1, "title": "test",
                                           "url": url + "/-/issues/1"}}

        def deliver(key, status, delivery="same"):
            name = "Issue Hook" if provider == "gitlab" else "issues"
            webhook(provider, name, event, delivery, key=key, status=status)

        deliver("wrong", 401)
        if migrated:
            deliver(keys[provider], 200)
            assert github_connection()["lastDeliveryId"] is None
            deliver(keys[provider], 202, "after-upgrade")
            assert github_connection()["lastDeliveryId"] == "after-upgrade"
        else:
            deliver(keys[provider], 202)
        if seed:
            assert github_connection()["verifiedAt"]
            item, = query("work.list?input=%7B%7D")
            assert item["status"] == "received"
            return item["id"]
        deliver(keys[provider], 200)
        if provider == "gitea":
            def tea_connection():
                return next(c for c in query("projects.connections") if c["projectId"] == "gitea")

            before = tea_connection()
            assert before["verifiedAt"] and before["secretAvailable"] and not before["secretChanged"]
            replacement = secrets.token_hex(32)
            # Rotate by rename just as a host-side secret manager would. A
            # single-file bind mount would still point to the original inode.
            staged = key_file.with_suffix(".next")
            staged.write_text(replacement + "\n")
            staged.chmod(0o600)
            staged.replace(key_file)
            ready = tea_connection()
            assert ready == dict(before, secretChanged=True)
            deliver(keys[provider], 401)
            deliver(replacement, 200)
            assert tea_connection() == ready
            print("Atomic directory rotation rejected the old key and preserved the prior receipt", flush=True)
            assert replacement not in json.dumps(ready)
            key_file.write_text("")
            deliver(replacement, 503)
            assert tea_connection() == dict(ready, secretAvailable=False, secretChanged=False)
            assert github_connection()["secretAvailable"]
            key_file.write_text(replacement + "\n")
            assert tea_connection() == ready
            deliver(replacement, 200)
            assert tea_connection()["secretChanged"]
            deliver(replacement, 202, "after-rotation")
            assert not tea_connection()["secretChanged"]
            assert tea_connection()["lastDeliveryId"] == "after-rotation"
            print("Gitea secret outage and recovery preserved the receipt and other bindings", flush=True)
            keys[provider] = replacement

    items = query("work.list?input=%7B%7D")
    if previous:
        assert any(item["id"] == previous for item in items)
        print("Upgrade preserved pending work and deduplication, and required a fresh receipt")
    assert len(items) == 3 and {row["projectId"] for row in items} == set(providers)
    assert poll("claim")["job"] is None
    for row in items:
        assert row["status"] == "received"
        def other_items():
            return {r["id"]: (r["status"], r.get("error"), r.get("prUrl"), r.get("resultSha"))
                    for r in query("work.list?input=%7B%7D") if r["id"] != row["id"]}

        unchanged = other_items()
        rpc("work.approve", {"id": row["id"]})
        claim_id = str(uuid.uuid4())
        job = poll("claim", claimId=claim_id)["job"]
        assert poll("claim", claimId=str(uuid.uuid4()))["job"] is None
        assert poll("claim", claimId=claim_id)["job"] == job
        assert job["itemId"] == row["id"] and job["projectId"] == row["projectId"]
        assert poll("claim")["job"] is None
        provider = row["projectId"]
        assert job["provider"] == provider
        url = "https://" + providers[provider] + "/team/demo"
        routes = {"github": "/pull/2", "gitea": "/pulls/2", "gitlab": "/-/merge_requests/2"}
        pr = url + routes[provider]
        sha = "a" * 40
        branch = "x-tinker/fix/" + row["id"]
        repo = {"id": 17, "full_name": "team/demo", "html_url": url}
        project = {"id": 17, "path_with_namespace": "team/demo", "web_url": url}

        def ci(passed):
            delivery = "ci-pass" if passed else "ci-fail"
            if provider == "gitlab":
                pipeline = {"id": 77, "ref": branch, "sha": sha, "status": "success" if passed else "failed",
                            "finished_at": "2026-01-01T00:00:02Z" if passed else "2026-01-01T00:00:01Z"}
                webhook(provider, "Pipeline Hook", {"project": project, "object_attributes": pipeline}, delivery)
            else:
                run = {"id": 77, "name": "check", "head_branch": branch, "head_sha": sha,
                       "html_url": url + "/actions/runs/77", "run_attempt": 2 if passed else 1,
                       "conclusion": "success" if passed else "failure"}
                webhook(provider, "workflow_run", {"repository": repo, "action": "completed", "workflow_run": run}, delivery)

        def current():
            return next(r for r in query("work.list?input=%7B%7D") if r["id"] == row["id"])

        poll("progress", id=job["id"], phase="publishing", base="b" * 40)
        assert poll("claim", claimId=claim_id) == {"job": None, "consumed": True}
        for other, route in routes.items():
            if other != provider:
                refusal = poll("success", expected=409, id=job["id"], commitSha=sha, prUrl=url + route)
                assert refusal["error"] == "PR provider mismatch"
        assert current()["status"] == "running"
        ci(False)  # The platform can deliver a result before the Worker acknowledges publication.
        assert other_items() == unchanged
        for _ in range(2):
            assert poll("success", id=job["id"], commitSha=sha, prUrl=pr)["settled"]
        result = current()
        assert result["status"] == "pr_open" and result["error"] == "CI: failure"
        assert result["prUrl"] == pr and result["resultSha"] == sha
        assert other_items() == unchanged
        ci(True)
        assert not current().get("error")
        for action, state in [("closed", "pr_closed"), ("reopened", "pr_open")]:
            if provider == "gitlab":
                mr = {"id": 43, "iid": 2, "title": "Draft", "url": pr, "source_branch": branch,
                      "action": "close" if action == "closed" else "reopen", "last_commit": {"id": sha}}
                webhook(provider, "Merge Request Hook", {"project": project, "object_attributes": mr}, action)
            else:
                pull = {"id": 43, "number": 2, "title": "Draft", "html_url": pr, "head": {"ref": branch, "sha": sha}}
                webhook(provider, "pull_request", {"repository": repo, "action": action, "pull_request": pull}, action)
            assert current()["status"] == state
            assert other_items() == unchanged
        print(provider, "passed provider binding, early CI, replay, retry and close/reopen", flush=True)
    final = query("work.list?input=%7B%7D")
    assert len(final) == 3 and all(r["status"] == "pr_open" and not r.get("error") for r in final)
    assert poll("claim")["job"] is None
    print("Three providers passed authentication, replay, rotation and Worker delivery checks")


def main():
    if not __debug__:
        raise RuntimeError("Run without Python optimization to enable assertions")
    parser = argparse.ArgumentParser()
    parser.add_argument("--upgrade-from", help="local legacy GitHub receiver image tag")
    args = parser.parse_args()
    name = "xtcheck" + secrets.token_hex(6)
    admin = secrets.token_hex(32)
    keys = {provider: secrets.token_hex(32) for provider in providers}
    with tempfile.TemporaryDirectory() as tmp:
        hooks = Path(tmp) / "hooks"
        hooks.mkdir(mode=0o700)
        key_file = hooks / "gitea"
        key_file.write_text(keys["gitea"] + "\n")
        master = Path(tmp) / "master.key"
        master.write_text(secrets.token_hex(32) + "\n")
        master.chmod(0o600)
        override = Path(tmp) / "test.json"
        override.write_text(json.dumps({"services": {"tinker": {
            "image": name + ":test", "healthcheck": {"interval": "2s"},
            "volumes": [f"{hooks}:/run/tinker-hooks:ro", f"{master}:/run/secrets/master:ro"],
        }}}))
        env = {k: v for k, v in os.environ.items() if not k.startswith(("X_TINKER_", "COMPOSE_", "GITHUB_WEBHOOK_", "GITLAB_WEBHOOK_", "GITEA_WEBHOOK_"))}
        env.update(PORT="127.0.0.1:0", X_TINKER_CONTAINER_NAME=name, X_TINKER_ADMIN_TOKEN=admin,
                   X_TINKER_CREDENTIAL_KEY_FILE="/run/secrets/master",
                   GITHUB_WEBHOOK_SECRET=keys["github"], GITLAB_WEBHOOK_SECRET=keys["gitlab"],
                   GITEA_WEBHOOK_SECRET_FILE="/run/tinker-hooks/gitea",
                   X_TINKER_WEBHOOK_CONNECTIONS=json.dumps([
                       dict(id=p, provider=p, instanceUrl="https://" + host, secretEnv=p.upper() + "_WEBHOOK_SECRET",
                            repositories=[dict(repositoryId="17", projectId=p)]) for p, host in providers.items()]))
        cmd = ["docker", "compose", "-p", name, "--env-file", "/dev/null",
               "-f", str(ROOT / "docker-compose.yml"), "-f", str(override)]
        def start(command, *options):
            subprocess.run(command + ["up", "--detach", *options, "--wait", "--wait-timeout", "90"],
                           env=env, check=True)
            address = subprocess.check_output(command + ["port", "tinker", "3200"], env=env, text=True).strip()
            assert address.startswith("127.0.0.1:")
            return "http://" + address

        try:
            previous = None
            if args.upgrade_from:
                # Both containers use only this run's new Compose volumes. Never
                # build or remove the supplied legacy image under its original tag.
                legacy = Path(tmp) / "legacy.json"
                legacy.write_text(json.dumps({"services": {"tinker": {
                    "image": args.upgrade_from,
                    "environment": {"X_TINKER_WEBHOOK_CONNECTIONS": json.dumps(
                        [json.loads(env["X_TINKER_WEBHOOK_CONNECTIONS"])[0]])},
                }}}))
                old = cmd + ["-f", str(legacy)]
                previous = exercise(start(old, "--no-build", "--pull", "never"), admin, keys, key_file, seed=True)
                subprocess.run(old + ["stop"], env=env, check=True)
            exercise(start(cmd, "--build"), admin, keys, key_file, previous=previous)
        finally:
            subprocess.run(cmd + ["down", "--volumes", "--rmi", "all"], env=env, check=True)


if __name__ == "__main__":
    main()
