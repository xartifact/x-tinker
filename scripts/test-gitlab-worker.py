"""Local GitLab CE + Runner acceptance. Requires Linux and a local Docker engine."""
import argparse
import json
import os
import secrets
import shutil
import ssl
import subprocess as sp
import tempfile
import urllib.request
from contextlib import ExitStack
from pathlib import Path

from forge_fixture import webhook_relay, port, retry_and_replay, verify_failure, wait, worker_stack

IMAGE = "gitlab/gitlab-ce@sha256:ee679d1bf127f7494bf39b8028193b4fab2dc71705856c19fc6f78ef94fc3716"


def start_lab(tmp, stack):
    name = "tinker-lab-" + secrets.token_hex(6)
    p = port()
    origin = f"https://127.0.0.1:{p}"
    cert = tmp / "lab.crt"
    key = tmp / "lab.key"
    sp.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
            "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
            "-keyout", key, "-out", cert], check=True, stderr=sp.DEVNULL)
    config = f"""
external_url '{origin}'
nginx['ssl_certificate'] = '/tmp/lab.crt'
nginx['ssl_certificate_key'] = '/tmp/lab.key'
letsencrypt['enable'] = false
prometheus_monitoring['enable'] = false
gitlab_kas['enable'] = false
gitlab_rails['gitlab_signup_enabled'] = false
gitlab_rails['initial_root_password'] = '{secrets.token_hex(24)}'
puma['worker_processes'] = 0
sidekiq['concurrency'] = 10
"""
    sp.run(["docker", "run", "--rm", "-d", "--name", name, "--hostname", name,
            "-p", f"127.0.0.1:{p}:{p}", "--shm-size", "256m",
            "-v", f"{cert}:/tmp/lab.crt:ro", "-v", f"{key}:/tmp/lab.key:ro",
            "-e", "GITLAB_OMNIBUS_CONFIG", IMAGE],
           env=dict(os.environ, GITLAB_OMNIBUS_CONFIG=config), check=True, stdout=sp.DEVNULL)
    stack.callback(sp.run, ["docker", "stop", "-t", "8", name], stdout=sp.DEVNULL)
    context = ssl.create_default_context(cafile=str(cert))
    token = ""

    def lab(path, data=None, method=None):
        headers = {"Content-Type": "application/json"}
        if token:
            headers["PRIVATE-TOKEN"] = token
        req = urllib.request.Request(origin + "/api/v4" + path, headers=headers, method=method,
                                     data=None if data is None else json.dumps(data).encode())
        with urllib.request.urlopen(req, context=context, timeout=20) as response:
            if path.endswith("/trace"):
                return response.read().decode(errors="replace")
            return json.loads(response.read() or "null")

    print("Waiting for local GitLab migrations", flush=True)
    wait(lambda: lab("/projects") is not None, seconds=480)
    setup = """
u = User.find_by_username!('root')
t = u.personal_access_tokens.create!(name: 'fixture', scopes: [:api, :write_repository], expires_at: Date.tomorrow)
puts t.token
"""
    token = sp.check_output(["docker", "exec", name, "gitlab-rails", "runner", setup], text=True).strip().splitlines()[-1]
    assert lab("/user")["username"] == "root"
    # Use the settings API so GitLab invalidates its cached defaults. A fresh
    # Sidekiq may otherwise reject the first Issue hook with a stale policy.
    setting = "allow_local_requests_from_web_hooks_and_services"
    assert lab("/application/settings", {setting: True}, "PUT")[setting] is True
    sp.run(["docker", "exec", name, "gitlab-ctl", "restart", "sidekiq"],
           check=True, timeout=120, stdout=sp.DEVNULL)
    gateway = sp.check_output(["docker", "inspect", "-f", "{{.NetworkSettings.Networks.bridge.Gateway}}", name], text=True).strip()
    print("Private GitLab CE ready", flush=True)
    return lab, origin, cert, token, gateway, name


def start_runner(stack, lab, origin, cert, name, project_id):
    binary = shutil.which("gitlab-runner")
    if not binary:
        raise RuntimeError("Install gitlab-runner on the Docker host")
    runner = name + "-runner-" + str(project_id)
    auth = lab("/user/runners", {"runner_type": "project_type", "project_id": project_id,
                                 "description": "fixture", "run_untagged": True})
    sp.run(["docker", "run", "--rm", "-d", "--name", runner, "--network", "container:" + name,
            "--user", "node", "--tmpfs", "/home/node:uid=1000,gid=1000", "-w", "/home/node", "-v", f"{binary}:/usr/local/bin/gitlab-runner:ro",
            "-v", f"{cert}:/tmp/ca.crt:ro", "-e", "CI_SERVER_TOKEN", "node:22", "gitlab-runner",
            "run-single", "--url", origin, "--tls-ca-file", "/tmp/ca.crt", "--executor", "shell",
            "--builds-dir", "/tmp/builds", "--cache-dir", "/tmp/cache"],
           env=dict(os.environ, CI_SERVER_TOKEN=auth["token"]), check=True, stdout=sp.DEVNULL)
    stack.callback(sp.run, ["docker", "stop", "-t", "3", runner], stdout=sp.DEVNULL)


def exercise(tmp, stack, info, codex, mr_pipeline):
    lab, origin, cert, token, gateway, name = info
    repo = lab("/projects", {"name": "demo-" + secrets.token_hex(5), "visibility": "private",
                              "initialize_with_readme": True, "default_branch": "main",
                              "shared_runners_enabled": False})
    api = "/projects/" + str(repo["id"])
    remote = repo["http_url_to_repo"]
    assert repo["visibility"] == "private" and remote.startswith(origin + "/root/")
    ci = """check:
  rules:
    - if: '$CI_COMMIT_TAG'
    - if: '$CI_COMMIT_BRANCH && $CI_COMMIT_BRANCH != $CI_DEFAULT_BRANCH'
  script:
    - test "$(cat providers.txt)" = gitlab,gitea
    - if [ ! -f /tmp/once ]; then touch /tmp/once; echo intended-failure; exit 1; fi
"""
    if mr_pipeline:
        ci = ci.replace("$CI_COMMIT_BRANCH && $CI_COMMIT_BRANCH != $CI_DEFAULT_BRANCH",
                        '$CI_PIPELINE_SOURCE == "merge_request_event" || $CI_COMMIT_BRANCH == "release-check"')
    lab(api + "/repository/files/.gitlab-ci.yml", {"branch": "main", "content": ci,
                                                   "commit_message": "Configure check [skip ci]"})
    start_runner(stack, lab, origin, cert, name, repo["id"])
    cli, policy, config, worker, signing, callback = worker_stack(
        tmp, stack, codex, origin, cert, token, repo["id"], remote, "gitlab", "oauth2", port(), gateway)
    relay_port, deliveries, _ = webhook_relay(stack, callback, "gitlab", gateway)
    lab(api + "/hooks", {"url": f"http://{gateway}:{relay_port}/hook", "token": signing, "issues_events": True,
                         "push_events": True, "tag_push_events": True,
                         "merge_requests_events": True, "pipeline_events": True})
    issue = lab(api + "/issues", {"title": "Track GitLab and Gitea support", "description":
        "Make just one change. Create providers.txt with exactly one line: gitlab,gitea"})
    print("Waiting for issue webhook", flush=True)
    tasks = lambda: cli("work", "list", "--project", "demo")
    # gitlab-ctl returns before the newly restarted Sidekiq is fetching jobs.
    # Allow cold startup without sending a second Issue or fabricating a delivery.
    def first_issue_processed():
        return len(deliveries) == 3
    wait(first_issue_processed, 240)
    assert deliveries == [401, 202, 200]
    item, = tasks()
    assert item["status"] == "received" and item["url"] == issue["web_url"]
    issue_api = api + "/issues/" + str(issue["iid"])
    lab(issue_api, {"title": "Edited support request"}, "PUT")
    wait(lambda: tasks()[0]["title"] == "Edited support request")
    for action, expected in [("close", "rejected"), ("reopen", "received")]:
        lab(issue_api, {"state_event": action}, "PUT")
        wait(lambda: tasks()[0]["status"] == expected)
    restored, = tasks()
    assert restored["id"] == item["id"]
    verify_failure(cli, restored, worker)
    assert len(lab(api + "/repository/branches")) == 1 and not lab(api + "/merge_requests")
    result, attempts = retry_and_replay(cli, item, policy, config, worker)
    assert attempts[0]["base"] == attempts[1]["base"] == lab(api + "/repository/branches/main")["commit"]["id"]
    mr, = lab(api + "/merge_requests")
    assert mr["draft"] and mr["web_url"] == result["prUrl"] and mr["target_branch"] == "main"
    assert issue["web_url"] in mr["description"]
    assert mr["sha"] == attempts[0]["resultSha"] == result["commitSha"]
    assert tasks()[0]["status"] == "pr_open"
    print("Waiting for Runner failure", flush=True)
    wait(lambda: tasks()[0].get("error") == "CI: failure", 90)
    job, = [j for j in lab(api + "/jobs?scope[]=failed") if j["name"] == "check" and j["commit"]["id"] == mr["sha"]]
    if mr_pipeline:
        pipeline = lab(api + "/pipelines/" + str(job["pipeline"]["id"]))
        assert pipeline["source"] == "merge_request_event"
        events = cli("event", "list", "repository", "--project", "demo", "--kind", "ci_run")
        assert any(e["details"].get("nativeId") == str(pipeline["id"])
                   and e["details"].get("headRepositoryId") == str(repo["id"])
                   and e["details"].get("branch") == mr["source_branch"] for e in events)
        print("MR pipeline matched the source project and draft branch", flush=True)
    assert job["status"] == "failed"
    assert "intended-failure" in lab(api + "/jobs/" + str(job["id"]) + "/trace")
    path = api + "/merge_requests/" + str(mr["iid"])
    lab(path, {"state_event": "close"}, "PUT")
    wait(lambda: tasks()[0]["status"] == "pr_closed")
    # A newer successful pipeline on a different ref must not clear this MR's failure.
    other = "release-check"
    lab(api + "/repository/branches", {"branch": other, "ref": mr["sha"]})
    def other_succeeded():
        events = cli("event", "list", "repository", "--project", "demo", "--kind", "ci_run")
        return any(e["details"].get("branch") == other and e["details"].get("commitSha") == mr["sha"]
                   and e["details"].get("conclusion") == "success" for e in events)
    wait(other_succeeded, 90)
    assert tasks()[0].get("error") == "CI: failure"
    print("Same SHA on another branch passed without clearing the MR failure", flush=True)
    # A tag may have the same name and SHA as the MR source branch.
    tag = mr["source_branch"]
    lab(api + "/repository/tags", {"tag_name": tag, "ref": mr["sha"]})
    def tag_succeeded():
        events = cli("event", "list", "repository", "--project", "demo", "--kind", "ci_run")
        return any(e["details"].get("tag") == tag and e["details"].get("commitSha") == mr["sha"]
                   and e["details"].get("conclusion") == "success" for e in events)
    def both_pushes():
        events = cli("event", "list", "repository", "--project", "demo", "--kind", "push")
        refs = [e["details"] for e in events if e["details"].get("commitSha") == mr["sha"]]
        return (any(d.get("tag") == tag and d["action"] == "tagged" for d in refs)
                and any(d.get("branch") == tag and not d.get("tag") for d in refs))
    wait(both_pushes, 90)
    print("CLI distinguished same-name tag and branch pushes on one commit", flush=True)
    wait(tag_succeeded, 90)
    assert tasks()[0].get("error") == "CI: failure"
    print("Same-name tag passed without clearing the MR failure", flush=True)
    retry = lab(api + "/jobs/" + str(job["id"]) + "/retry", {})
    wait(lambda: lab(api + "/jobs/" + str(retry["id"]))["status"] == "success", 90)
    wait(lambda: not tasks()[0].get("error"))
    assert tasks()[0]["status"] == "pr_closed"
    lab(path, {"state_event": "reopen"}, "PUT")
    wait(lambda: tasks()[0]["status"] == "pr_open")
    assert not tasks()[0].get("error")
    lab(path, {"title": "Track support"}, "PUT")
    wait(lambda: lab(path)["detailed_merge_status"] == "mergeable", 60)
    lab(path + "/merge", {"sha": mr["sha"]}, "PUT")
    wait(lambda: tasks()[0]["status"] == "merged")
    wait(lambda: lab(api + "/issues/" + str(issue["iid"]))["state"] == "closed")
    assert len(tasks()) == 1
    print("PASS: private GitLab, failed verification, retry, replay, Runner failure/recovery, MR close/reopen/merge",
          result["commitSha"], flush=True)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run without Python optimization so acceptance assertions are enabled")
    parser = argparse.ArgumentParser()
    parser.add_argument("--codex", action="store_true", help="use the logged-in Codex CLI for both attempts")
    parser.add_argument("--mr-pipeline", action="store_true", help="run the draft check as a merge request pipeline")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as directory, ExitStack() as cleanup:
        root = Path(directory)
        exercise(root, cleanup, start_lab(root, cleanup), args.codex, args.mr_pipeline)
