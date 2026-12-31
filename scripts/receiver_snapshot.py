"""Offline x-tinker receiver backups. Only restore trusted snapshots to new Docker volumes."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True).strip()


def ensure_offline(volumes):
    for volume in volumes:
        docker("volume", "inspect", volume)
        if docker("ps", "-q", "--filter", "volume=" + volume):
            raise RuntimeError("Stop all containers using " + volume + " before backup")


def archive(image, volume, role, stream, restore=False):
    # No host directory, network, service credentials or Docker socket in the helper.
    mount = "type=volume,src=" + volume + ",dst=/snapshot,volume-nocopy"
    marker = "PG_VERSION" if role == "data" else ".x-tinker/config.json"
    check = 'test -s "$1" || { echo "Missing $1" >&2; exit 1; }'
    if restore:
        command = 'test -z "$(ls -A)" && tar --numeric-owner -xpf - || exit 1; ' + check
    else:
        mount += ",readonly"
        command = check + '; exec tar --numeric-owner -cf - .'
    subprocess.run(["docker", "run", "--rm", "-i", "--pull", "never", "--network", "none",
                    "--read-only", "--mount", mount, "--workdir", "/snapshot", "--entrypoint", "sh",
                    image, "-ec", command, "snapshot", marker], check=True,
                   stdin=stream if restore else subprocess.DEVNULL, stdout=None if restore else stream)


def prepare_restored_database(image, volume):
    """Run only on the new copy, before exposing it to the service network."""
    code = """
      import { createDb } from "@xartifact/x-tinker-db";
      import { revokeNode } from "./src/dispatch/worker.ts";
      import { resetPendingAfterRestore } from "./src/work-items/store.ts";
      const db = await createDb("/snapshot");
      try {
        const reset = await resetPendingAfterRestore();
        console.log("Pending dispatches returned for approval:", reset);
        const client = db.$client;
        await client.exec("UPDATE workers SET revoked = true WHERE NOT paired AND NOT revoked");
        const active = await client.query("SELECT id FROM workers WHERE paired AND NOT revoked");
        for (const { id } of active.rows) {
          if (!await revokeNode(id)) throw Error("Could not revoke restored Worker");
        }
        const remaining = await client.query("SELECT 1 FROM workers WHERE NOT revoked LIMIT 1");
        if (remaining.rows.length) throw Error("Restored Worker authorization still active");
      } finally {
        await db.$client.close();
      }
    """
    subprocess.run(["docker", "run", "--rm", "--pull", "never", "--network", "none",
                    "--read-only", "--tmpfs", "/tmp", "--mount",
                    "type=volume,src=" + volume + ",dst=/snapshot,volume-nocopy",
                    "--entrypoint", "bun", image, "--no-env-file", "-e", code], check=True)


def prepare_restored_config(image, volume):
    code = """
      import { suspendRestoredCredentials } from "./src/credentials/index.ts";
      console.log("Restored credentials awaiting review:", await suspendRestoredCredentials());
    """
    subprocess.run(["docker", "run", "--rm", "--pull", "never", "--network", "none",
                    "--read-only", "--env", "CONFIG_ROOT=/snapshot", "--mount",
                    "type=volume,src=" + volume + ",dst=/snapshot,volume-nocopy",
                    "--entrypoint", "bun", image, "--no-env-file", "-e", code], check=True)


def checksum(stream):
    stream.seek(0)
    digest = hashlib.sha256()
    for block in iter(lambda: stream.read(1024 * 1024), b""):
        digest.update(block)
    stream.seek(0)
    return digest.hexdigest()


def snapshot(action, image, directory, data, config):
    volumes = {"data": data, "config": config}
    if data == config or not all(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]+", v) for v in volumes.values()):
        raise ValueError("Specify distinct Docker volume names")
    image = docker("image", "inspect", "--format", "{{.Id}}", image)
    manifest = directory / "manifest.json"
    if action == "backup":
        ensure_offline(volumes.values())
        directory.mkdir(mode=0o700)
        hashes = {}
        for role, volume in volumes.items():
            with (directory / (role + ".tar")).open("x+b") as stream:
                archive(image, volume, role, stream)
                hashes[role] = checksum(stream)
        ensure_offline(volumes.values())
        # Write the completion marker only once both archives are available.
        metadata = {"version": 1, "volumes": volumes, "sha256": hashes, "helper": image}
        manifest.write_text(json.dumps(metadata) + "\n")
        return

    if action != "restore":
        raise ValueError("Unknown operation")
    metadata = json.loads(manifest.read_text())
    if metadata.get("version") != 1:
        raise ValueError("Unsupported backup format")
    if set(volumes.values()).intersection(docker("volume", "ls", "-q").splitlines()):
        raise ValueError("Restore requires two new volumes")
    with (directory / "data.tar").open("rb") as db, (directory / "config.tar").open("rb") as cfg:
        streams = {"data": db, "config": cfg}
        for role, stream in streams.items():
            if checksum(stream) != metadata["sha256"][role]:
                raise ValueError("Checksum mismatch for " + role)
        label = "x-tinker.restore=" + secrets.token_hex(16)
        for role, volume in volumes.items():
            docker("volume", "create", "--label", label, volume)
            details = json.loads(docker("volume", "inspect", volume))[0]
            if (details.get("Labels") or {}).get("x-tinker.restore") != label.split("=")[1]:
                raise RuntimeError("Restore target already exists")
            archive(image, volume, role, streams[role], restore=True)
            if role == "data":
                prepare_restored_database(image, volume)
            else:
                prepare_restored_config(image, volume)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["backup", "restore"])
    parser.add_argument("directory", type=Path)
    for flag in ("image", "data", "config"):
        parser.add_argument("--" + flag, required=True)
    os.umask(0o077)
    args = parser.parse_args()
    snapshot(**vars(args))
    if args.action == "restore":
        print("Restored Worker identities and pairing codes invalidated. Pair trusted nodes again.")
    print("Receiver snapshot operation completed")
