"""Rehearse an image switch on disposable volumes. Only local image IDs are used."""
import argparse
import json
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

from receiver_snapshot import snapshot

ROOT = Path(__file__).resolve().parents[1]


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True).strip()


def request(base, path, data=None, headers=None):
    req = urllib.request.Request(base + path, None if data is None else json.dumps(data).encode(),
                                 {"Content-Type": "application/json", **(headers or {})})
    with urllib.request.urlopen(req, timeout=10) as response:
        return json.load(response)


def webhook_bridge(tmp, name):
    tls = tmp / "tls"
    tls.mkdir()
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                    "-subj", "/CN=xtinker-webhook", "-addext", "subjectAltName=DNS:xtinker-webhook",
                    "-keyout", str(tls / "privkey.pem"), "-out", str(tls / "fullchain.pem")],
                   check=True, stderr=subprocess.PIPE)
    env = {**os.environ, "XT_SENDER_NETWORK": name, "XT_RECEIVER_NETWORK": name + "-receiver",
           "XT_WEBHOOK_TLS_DIR": str(tls)}
    def compose(*args):
        subprocess.run(["docker", "compose", "-p", name, "--env-file", "/dev/null",
                        "-f", str(ROOT / "deploy/xcart/compose.yml"), *args], env=env, check=True)
    return compose


def probe_gateway(network, image, delivery, mounts, pair):
    flags = ["--rm", "--pull", "never", "--network", network]
    for key, value in delivery.items():
        flags += ["-e", key + "=" + value]
    for mount in mounts:
        flags += ["-v", mount]
    # Probe from the sender network and its runtime, with no database or admin access.
    for path in ["scripts/check-xcart-webhook.ts", "apps/server/src/secret-source.ts"]:
        flags += ["-v", f"{ROOT / path}:/probe/{path}:ro"]
    print(docker("run", *flags, image, "bun", "--no-env-file", "/probe/scripts/check-xcart-webhook.ts",
                 "--gateway", pair + "=fixture"), flush=True)


def rehearse(images, tmp, https):
    name = "xt-rollout-" + secrets.token_hex(6)
    admin = secrets.token_hex(32)
    key = tmp / "key"
    key.write_text(secrets.token_hex(32) + "\n")
    key.chmod(0o600)
    bridge = webhook_bridge(tmp, name) if https else None
    containers = {}
    volumes = []

    def stop(service):
        if service in containers:
            docker("stop", "-t", "10", containers[service])
            docker("rm", "-v", containers[service])
            del containers[service]

    def start(service, image, env, mounts, port=None, health=None):
        stop(service)
        settings = tmp / service
        settings.write_text("".join(f"{k}={v}\n" for k, v in env.items()))
        network = name + "-receiver" if https and service == "tinker" else name
        flags = ["--network", network, "--network-alias", service, "--env-file", str(settings)]
        if service == "tinker":
            flags += ["--network-alias", "x-tinker"]
        if port:
            flags += ["-p", f"127.0.0.1::{port}"]
        for mount in mounts:
            flags += ["-v", mount]
        cid = docker("run", "-d", "--pull", "never", *flags, image)
        containers[service] = cid
        if port:
            addr = docker("port", cid, str(port))
            assert addr.startswith("127.0.0.1:")
            base = "http://" + addr
        for _ in range(90):
            if docker("inspect", "-f", "{{.State.Running}}", cid) != "true":
                break
            try:
                if port:
                    request(base, health)
                    return base
                if docker("exec", cid, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"):
                    return
            except (OSError, ValueError, subprocess.CalledProcessError):
                time.sleep(1)
        logs = subprocess.run(["docker", "logs", "--tail", "30", cid], capture_output=True, text=True)
        excerpt = (logs.stdout + logs.stderr)[-1500:]
        for value in (admin, password, key.read_text().strip()):
            excerpt = excerpt.replace(value, "[redacted]")
        raise RuntimeError(f"{service} not ready: {excerpt}")

    password = secrets.token_hex(24)
    database = {"DATABASE_URL": f"postgresql://postgres:{password}@db:5432/postgres"}
    receiver = {"X_TINKER_ADMIN_TOKEN": admin, "CONFIG_ROOT": "/config", "DB_DIR": "/data"}
    mounts = [name + "-config:/config", name + "-data:/data"]
    secret_mount = [str(key) + ":/run/webhook.key:ro"]

    def rpc(method, data, query=False):
        path = "/trpc/" + method
        if query:
            path += "?input=" + urllib.parse.quote(json.dumps(data))
        return request(tinker, path, None if query else data, {"Authorization": "Bearer " + admin})["result"]["data"]

    def post(path, data):
        return request(cart, "/api/" + path, data, {"X-Workspace-Id": "WS-000"})

    def create_task(title):
        product = post("products", {"name": title, "description": "fixture"})["id"]
        activity = post("user-activities", {"productId": product, "name": title, "description": "fixture"})["id"]
        fields = {"title": title, "description": "fixture", "estimation": 1}
        story = post("stories", {**fields, "activityId": activity, "priority": "high"})["id"]
        task = post("dev-tasks", {**fields, "storyId": story, "priority": "P2", "dependencies": []})["id"]
        return product, "dev-tasks/" + task

    def items():
        return rpc("work.list", {"source": "xcart_task"}, True)

    docker("network", "create", name)
    try:
        if bridge:
            docker("network", "create", name + "-receiver")
            bridge("up", "-d", "--pull", "never")
        for suffix in ("-data", "-config"):
            volumes.append(docker("volume", "create", name + suffix))
        start("db", images["postgres"], {"POSTGRES_PASSWORD": password}, [])
        cart = start("cart", images["old_cart"], database, [], 8787, "/health/ready")
        tinker = start("tinker", images["old_tinker"], receiver, mounts, 3200, "/health")
        rpc("projects.create", {"id": "fixture", "name": "Fixture", "repo": {"remote": "", "projectPath": ""}})
        product, task = create_task("Allowed")
        _, excluded = create_task("Excluded")
        print("Seeded isolated legacy services", flush=True)

        tinker = start("tinker", images["tinker"], {**receiver, "X_TINKER_XCART_WEBHOOK_SECRET_FILE": "/run/webhook.key"},
                       mounts + secret_mount, 3200, "/health")
        rpc("projects.update", {"id": "fixture", "expectedXcartProductId": None, "xcartProductId": product})
        pair = "WS-000:" + product
        delivery = {"X_CARTOGRAPHER_TASK_WEBHOOK_SCOPE": pair,
                    "X_CARTOGRAPHER_TASK_WEBHOOK_URL": "http://tinker:3200/api/xcart/tasks",
                    "X_CARTOGRAPHER_TASK_WEBHOOK_SECRET_FILE": "/run/webhook.key"}
        sender_mounts = secret_mount.copy()
        if bridge:
            delivery.update(X_CARTOGRAPHER_TASK_WEBHOOK_URL="https://xtinker-webhook:8443/api/xcart/tasks",
                            NODE_EXTRA_CA_CERTS="/run/webhook-ca.pem")
            sender_mounts.append(str(tmp / "tls/fullchain.pem") + ":/run/webhook-ca.pem:ro")
            probe_gateway(name, images["cart"], delivery, sender_mounts, pair)
        else:
            subprocess.run(["bun", "--no-env-file", str(ROOT / "scripts/check-xcart-webhook.ts"), pair + "=fixture"],
                           env={"PATH": os.environ["PATH"], **delivery, "X_CARTOGRAPHER_TASK_WEBHOOK_URL": tinker + "/api/xcart/tasks",
                                "X_CARTOGRAPHER_TASK_WEBHOOK_SECRET_FILE": str(key)}, check=True)
        cart = start("cart", images["cart"], {**database, **delivery}, sender_mounts, 8787, "/health/ready")
        todo = {"status": "todo", "reason": "isolated test"}
        post(excluded + "/status", todo)
        assert not items()
        post(task + "/status", todo)
        row, = items()
        assert (row["projectId"], row["status"], row["title"]) == ("fixture", "received", "Allowed")
        post(task + "/claim", {"reason": "详细认领说明" * 300})
        delivered, = items()
        assert delivered["id"] == row["id"] and delivered["status"] == "superseded"
        print("Candidate pair passed HTTP delivery and scope checks", flush=True)

        cart = start("cart", images["old_cart"], database, [], 8787, "/health/ready")
        tinker = start("tinker", images["old_tinker"], receiver, mounts, 3200, "/health")
        assert rpc("projects.get", {"id": "fixture"}, True)["name"] == "Fixture"
        assert request(cart, "/api/" + task, headers={"X-Workspace-Id": "WS-000"})["status"] == "in_progress"
        print("Rollback preserved project and task", flush=True)

        # Old receivers may have no API for these work items. Check their data
        # again after a second switch, using the same volumes and DB.
        tinker = start("tinker", images["tinker"], {**receiver, "X_TINKER_XCART_WEBHOOK_SECRET_FILE": "/run/webhook.key"},
                       mounts + secret_mount, 3200, "/health")
        cart = start("cart", images["cart"], {**database, **delivery}, sender_mounts, 8787, "/health/ready")
        if bridge:
            probe_gateway(name, images["cart"], delivery, sender_mounts, pair)
        assert items() == [delivered]
        assert rpc("projects.get", {"id": "fixture"}, True)["xcartProductId"] == product
        assert request(cart, "/api/" + task, headers={"X-Workspace-Id": "WS-000"})["status"] == "in_progress"
        print("Second upgrade preserved binding, work item and claim", flush=True)

        def register(code):
            return request(tinker, "/api/worker/pair", {}, {"Authorization": "Bearer " + code})

        def heartbeat(secret):
            return request(tinker, "/api/worker/poll", {"action": "heartbeat", "agents": ["codex"]},
                           {"Authorization": "Bearer " + secret})

        old_node = register(rpc("workers.pair", {"name": "before-backup"})["code"])
        assert heartbeat(old_node["secret"]) == {"ok": True}
        unused = rpc("workers.pair", {"name": "pending-before-backup"})
        assert [w["id"] for w in rpc("workers.pending", None, True)] == [unused["id"]]

        credential = dict(name="fixture", host="github.com", projects=[], expiresAt=None, source={"kind": "gh"})
        saved = rpc("credentials.save", credential)
        backup = tmp / "snapshot"
        original = (name + "-data", name + "-config")
        restored = (name + "-restored-data", name + "-restored-config")
        def rejected(action, targets, error):
            try:
                snapshot(action, images["tinker"], backup, *targets)
            except (RuntimeError, ValueError) as exc:
                assert error in str(exc), exc
            else:
                raise AssertionError("Unexpected snapshot acceptance")

        rejected("backup", original, "Stop all containers")
        stop("tinker")
        # Simulate the interval after an event commits but before the dispatch timer runs.
        pending_id = docker("run", "--rm", "--network", "none", "--pull", "never",
                            "-v", mounts[1], "--entrypoint", "bun", images["tinker"], "-e", """
          import { createDb, workItems } from "@xartifact/x-tinker-db";
          const db = await createDb("/data");
          const [item] = await db.insert(workItems).values({
            projectId: "fixture", source: "ci_run", idempotencyKey: "snapshot-ci", title: "Check restore",
            url: "", status: "approved", policy: "draft_pr", dispatchPending: true
          }).returning();
          await db.$client.close();
          console.log(item.id);
        """)
        snapshot("backup", images["tinker"], backup, *original)
        rejected("restore", original, "new volumes")
        config = backup / "config.tar"
        size = config.stat().st_size
        with config.open("ab") as stream:
            stream.write(b"damaged")
        rejected("restore", restored, "Checksum mismatch")
        assert not set(restored).intersection(docker("volume", "ls", "-q").splitlines())
        with config.open("r+b") as stream:
            stream.truncate(size)
        snapshot("restore", images["tinker"], backup, *restored)
        volumes.extend(restored)
        restored_mounts = [restored[0] + ":/data", restored[1] + ":/config"]
        tinker = start("tinker", images["tinker"], {**receiver, "X_TINKER_XCART_WEBHOOK_SECRET_FILE": "/run/webhook.key"},
                       restored_mounts + secret_mount, 3200, "/health")
        assert items() == [delivered]
        assert rpc("projects.get", {"id": "fixture"}, True)["xcartProductId"] == product
        if bridge:
            probe_gateway(name, images["cart"], delivery, sender_mounts, pair)
        entry, = rpc("credentials.list", None, True)["entries"]
        assert entry["restoreId"] and entry["revision"] == saved["revision"] + 1
        assert rpc("credentials.check", {"id": saved["id"]})["status"] == "restore_pending"
        rpc("credentials.save", dict(credential, id=saved["id"], revision=entry["revision"],
                                     confirmRestore=entry["restoreId"]))
        assert not rpc("credentials.list", None, True)["entries"][0].get("restoreId")
        print("Restored credentials suspended until reviewed", flush=True)
        pending_item = rpc("work.get", {"id": pending_id}, True)
        assert pending_item["status"] == "received" and not pending_item["dispatchPending"]
        history = rpc("work.history", {"id": pending_id}, True)
        assert [(event["actor"], event["reason"]) for event in history[1:]] == [("system", "snapshot_restore")]
        print("Restored CI dispatch requires fresh approval, with system history", flush=True)
        assert rpc("workers.list", None, True) == []
        assert rpc("workers.pending", None, True) == []
        for operation, credential in [(heartbeat, old_node["secret"]), (register, unused["code"])]:
            try:
                operation(credential)
            except urllib.error.HTTPError as exc:
                assert exc.code == 401
            else:
                raise AssertionError("Restored Worker credentials remained valid")
        new_node = register(rpc("workers.pair", {"name": "after-restore"})["code"])
        assert heartbeat(new_node["secret"]) == {"ok": True}
        assert new_node["id"] != old_node["id"]
        print("Offline restore preserved binding and work item, rejected old credentials and allowed new pairing", flush=True)

        rpc("projects.update", {"id": "fixture", "expectedXcartProductId": product, "xcartProductId": None})
        rpc("projects.create", {"id": "replacement", "name": "Replacement",
                                "repo": {"remote": "", "projectPath": ""}, "xcartProductId": product})
        post(task + "/status", todo)
        reopened, = items()
        assert reopened["id"] == delivered["id"]
        assert (reopened["projectId"], reopened["status"]) == ("replacement", "received")
        audit = rpc("work.history", {"id": reopened["id"]}, True)
        changes = [(e["beforeProjectId"], e["afterProjectId"], e["beforeStatus"], e["afterStatus"])
                   for e in audit if e["afterProjectId"] is not None]
        assert changes == [("fixture", "replacement", "superseded", "received")]
        print("Reopened task retained its ID and recorded the new project and status together", flush=True)
        rejected = rpc("work.reject", {"id": reopened["id"], "version": reopened["decisionVersion"]})
        assert rejected["status"] == "rejected"
        post(task + "/claim", {"reason": "claim after rejection"})
        closed, = items()
        assert closed["status"] == "superseded"
        post(task + "/status", todo)
        fresh, = items()
        assert (fresh["id"], fresh["status"], fresh["dispatchRunId"]) == (reopened["id"], "received", None)
        assert fresh["decisionVersion"] != reopened["decisionVersion"]
        try:
            rpc("work.approve", {"id": fresh["id"], "version": reopened["decisionVersion"]})
        except urllib.error.HTTPError as exc:
            assert exc.code == 409
        else:
            raise AssertionError("An approval from the previous cycle was accepted")
        assert items() == [fresh]
        print("Reopened task rejected approval from the prior cycle", flush=True)
        print("Rejection expired only after the signed claim and a new todo cycle", flush=True)
    finally:
        for cid in containers.values():
            subprocess.run(["docker", "rm", "-fv", cid], stdout=subprocess.DEVNULL, check=True)
        if volumes:
            docker("volume", "rm", *volumes)
        if bridge:
            bridge("down")
            docker("network", "rm", name + "-receiver")
        docker("network", "rm", name)


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run without -O so all assertions are enabled")
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("old-cart", "old-tinker", "cart", "tinker"):
        parser.add_argument("--" + option, required=True)
    parser.add_argument("--postgres", default="postgres:18-alpine")
    parser.add_argument("--https", action="store_true", help="Exercise the two-network TLS bridge")
    args = vars(parser.parse_args())
    https = args.pop("https")
    images = {k: docker("image", "inspect", "--format", "{{.Id}}", v) for k, v in args.items()}
    print(json.dumps(images), flush=True)
    with tempfile.TemporaryDirectory() as directory:
        rehearse(images, Path(directory), https)
