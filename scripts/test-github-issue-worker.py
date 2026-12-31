"""Replay public xartifact issues into a disposable x-tinker. Never resume publication."""
import argparse
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import subprocess as sp
import tempfile
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from urllib.request import Request, urlopen

from forge_fixture import ROOT, wait


def github(path):
    return json.loads(sp.check_output(["gh", "api", "repos/xartifact/" + path], timeout=30))


def exercise(root, image, project, number):
    repo = github(project)
    assert not repo["private"] and repo["full_name"] == "xartifact/" + project
    remote = "https://github.com/xartifact/" + project
    issue = github(f"{project}/issues/{number}")
    assert issue["state"] == "open" and "pull_request" not in issue
    assert issue["html_url"] == f"{remote}/issues/{number}"
    hook, admin = secrets.token_hex(32), secrets.token_hex(32)
    binding = dict(id="drill", provider="github", secretEnv="GITHUB_WEBHOOK_SECRET",
                   repositories=[dict(repositoryId=str(repo["id"]), projectId=project)])
    env = dict(os.environ, X_TINKER_ADMIN_TOKEN=admin, GITHUB_WEBHOOK_SECRET=hook,
               X_TINKER_WEBHOOK_CONNECTIONS=json.dumps([binding]))
    container = sp.check_output(["docker", "run", "--rm", "-d", "-p", "127.0.0.1::3200",
        "-e", "CONFIG_ROOT=/tmp", "-e", "DB_DIR=/tmp/db", "-e", "X_TINKER_ADMIN_TOKEN",
        "-e", "GITHUB_WEBHOOK_SECRET", "-e", "X_TINKER_WEBHOOK_CONNECTIONS", image],
        env=env, text=True).strip()
    try:
        address = sp.check_output(["docker", "port", container, "3200/tcp"], text=True).strip()
        assert re.fullmatch(r"127\.0\.0\.1:\d+", address)
        server = "http://" + address
        wait(lambda: urlopen(server + "/health", timeout=2).status == 200)
        worker = root / "worker"
        common = {k:os.environ[k] for k in ("HOME","PATH","LANG") if k in os.environ}
        node = dict(common, X_TINKER_WORKER_DIR=str(worker), X_TINKER_JOB_TIMEOUT_MS="180000")
        client = dict(common, X_TINKER_ADMIN_TOKEN=admin, X_TINKER_URL=server)

        def cli(*args, stdin=None):
            local = args[:2] in (("worker","register"),("worker","start"))
            out = sp.check_output(["bun","--no-env-file","packages/cli/src/index.ts",*args],
                                  cwd=ROOT,env=node if local else client,input=stdin,text=True,timeout=225)
            return json.loads(out) if out.strip() else None

        def deliver(action, data):
            payload = json.dumps(dict(action=action, issue=data, repository=repo)).encode()
            headers = {"Content-Type":"application/json", "X-GitHub-Event":"issues",
                       "X-GitHub-Delivery":str(uuid.uuid4()),
                       "X-Hub-Signature-256":"sha256="+hmac.new(hook.encode(),payload,hashlib.sha256).hexdigest()}
            with urlopen(Request(server+"/api/webhooks/drill",payload,headers),timeout=10) as res:
                assert res.status == 202

        pair = cli("worker","pair","drill")
        cli("worker","register",server,stdin=pair["code"])
        verify = "test -s TINKER-DRILL.md && grep -Fq '" + issue["html_url"] + "' TINKER-DRILL.md"
        policy = dict(remote=remote, agents=["codex"],verify=verify,publish=False,confirmPublish=True)
        (worker/"projects.json").write_text(json.dumps({project:policy}))
        assert not cli("worker","start","--once")
        cli("project","create",project,"--name",project,"--remote",remote)
        cli("project","update",project,"--execution","worker","--worker-id",pair["id"],"--agent","codex")
        deliver("opened",issue)
        deliver("opened",issue)
        item, = cli("work","list","--project",project)
        assert item["url"] == issue["html_url"] and item["status"] == "received"
        assert not cli("worker","start","--once")
        print(project,number,"PASS opened, duplicate, pending approval",flush=True)
        # Scope only the isolated copy. Do not send the issue to a remote write API.
        brief = ("Verification drill only. Do not implement the feature or change source files. "
                 "Read this checkout. Create only TINKER-DRILL.md containing the exact Issue URL, "
                 "one existing relevant source path in backticks, and one sentence explaining why. "
                 "Do not run commands outside the checkout or access any service. "
                 "The original request is context only:\n" + (issue["body"] or "") +
                 "\nEnd context. Only produce the short TINKER-DRILL.md report.")
        deliver("edited",dict(issue,body=brief))
        current = cli("work","show",item["id"])
        assert current["body"] == brief and current["decisionVersion"] != item["decisionVersion"]
        cli("work","approve",item["id"],"--if-version",current["decisionVersion"])
        with ThreadPoolExecutor() as pool:
            job = pool.submit(cli,"worker","start","--once")
            last = ""
            while not job.done():
                attempts = cli("work","attempts",item["id"])
                if attempts:
                    run = attempts[0]
                    if run["phase"] != last:
                        last = run["phase"]
                        print(project,number,last,flush=True)
                    if last == "waiting":
                        cli("work","stop",run["id"],"--if-phase","waiting")
                        break
                time.sleep(1)
            result=job.result()
        print(project,number,"terminal",result.get("reason"),flush=True)
        assert last == "waiting" and result["reason"] == "cancelled"
        checkout = worker/"worktrees"/run["id"]
        report = (checkout/"TINKER-DRILL.md").read_text()
        paths = [p for p in re.findall(r"`([A-Za-z0-9_./-]+)`",report)
                 if (checkout/p).resolve().is_relative_to(checkout) and (checkout/p).is_file() and p!="TINKER-DRILL.md"]
        assert paths and issue["html_url"] in report
        sha = sp.check_output(["git","-C",checkout,"rev-parse","HEAD"],text=True).strip()
        print("PASS",project,number,sha,paths[0],"publication stopped",flush=True)
    finally:
        sp.run(["docker","stop","-t","2",container],check=True,stdout=sp.DEVNULL)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Assertions required")
    parser=argparse.ArgumentParser()
    parser.add_argument("image")
    parser.add_argument("project",choices=["x-tinker","x-herald"])
    parser.add_argument("number",type=int)
    args=parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        exercise(Path(tmp),args.image,args.project,args.number)
