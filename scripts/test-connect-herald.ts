// Real provider handler and consumer. Only the model backend and grant store are fixtures.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createXConnectHandler } from "../../x-herald/apps/gateway/src/gateway/x-connect";
import { createHeraldClient } from "../../x-connect/src/read-only";
import {
  callHerald,
  embed,
} from "../../x-arbiter/packages/arbiterd/src/herald";

const dir = await mkdtemp(join(tmpdir(), "xt-herald-"));
const keyFile = join(dir, "key"),
  tokenFile = join(dir, "connect");
const origin = "https://herald.test",
  instance = "gateway",
  connection = "node";
const token = randomUUID(),
  key = "xg_" + randomUUID();
const virtualKeyId = randomUUID();
let models = ["chat", "embed"],
  live = true,
  inference = 0;
const handler = createXConnectHandler(
  {
    origin,
    instance,
    connection,
    virtualKeyId,
    tokenSha256: createHash("sha256").update(token).digest("hex"),
  },
  async (id) => (live && id === virtualKeyId ? async () => models : null),
);
const config = {
  origin,
  keyFile,
  model: "chat",
  embeddingModel: "embed",
  connect: { instance, connection, tokenFile },
};
const original = globalThis.fetch;
try {
  await writeFile(keyFile, key, { mode: 0o600 });
  await writeFile(tokenFile, token, { mode: 0o600 });
  const sdk = createHeraldClient(
    { origin, instance, connection, token },
    handler,
  );
  assert.deepEqual(await sdk.listModels(), models);
  globalThis.fetch = (async (url, init) => {
    const req = new Request(url, init);
    const u = new URL(req.url);
    assert.equal(u.origin, origin);
    assert.equal(req.redirect, "error");
    if (u.pathname.startsWith("/api/v1/")) {
      assert.equal(req.headers.get("authorization"), "Bearer " + key);
      assert(!req.headers.has("x-connect-connection"));
      inference++;
      if (u.pathname.endsWith("/embeddings"))
        return Response.json({ data: [{ index: 0, embedding: [3, 4] }] });
      return Response.json({ choices: [{ message: { content: "ok" } }] });
    }
    assert.equal(req.method, "GET");
    assert.equal(
      req.headers.get("authorization"),
      u.pathname.startsWith("/.") ? null : "Bearer " + token,
    );
    return handler(req);
  }) as typeof fetch;
  const signal = AbortSignal.timeout(5000);
  assert.equal(await callHerald(config, "local", signal), "ok");
  assert.deepEqual(await embed(config, ["local"], signal), [[0.6, 0.8]]);
  models = ["chat"];
  await assert.rejects(embed(config, ["private"], signal));
  live = false;
  await assert.rejects(callHerald(config, "private", signal));
  await assert.rejects(sdk.listModels());
  assert.equal(inference, 2);
  console.log(
    "PASS x-connect + x-herald + x-arbiter catalog, inference, embedding, live revocation",
  );
} finally {
  globalThis.fetch = original;
  await rm(dir, { recursive: true, force: true });
}
