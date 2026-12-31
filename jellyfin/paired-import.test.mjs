import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import receiver from "./paired-import.cjs";
test("Authenticated HTTP import validates ownership, offset, digest and keeps existing files", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hc-import-"));
  const movies = join(root, "movies");
  await mkdir(movies);
  const owner = "a".repeat(32),
    token = "b".repeat(64);
  const server = receiver(token, owner, () => ({ HC_LIBRARY_MOVIES: movies }));
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  t.after(async () => {
    server.close();
    await rm(root, { recursive: true, force: true });
  });
  const send = async (p, status = 200, key = token) => {
    const r = await fetch(
      "http://127.0.0.1:" + server.address().port + "/media/import",
      {
        method: "POST",
        headers: { authorization: "Bearer " + key },
        body: JSON.stringify({ owner, ...p }),
      },
    );
    const body = await r.json();
    assert.equal(r.status, status, body.error);
    return body;
  };
  const row = {
    key: "m",
    file: "clip.mp4",
    bytes: 3,
    title: "Clip",
    location: "/data/movies",
  };
  const preview = { op: "preview", rows: [row] };
  await send(preview, 401, "bad");
  await send({ ...preview, owner: "c".repeat(32) }, 403);
  await send({ ...preview, rows: [{ ...row, location: "/tmp" }] }, 409);
  const { paths } = await send(preview);
  const begin = { op: "begin", row, dest: paths[0] };
  const part = { op: "chunk", offset: 0, data: "YWJj" };
  const first = await send(begin);
  await send({ ...part, id: first.id, offset: 1 }, 409);
  const second = await send(begin);
  await send({ ...part, id: second.id });
  await send({ op: "finish", id: second.id, digest: "0".repeat(64) }, 409);
  const { id } = await send(begin);
  await send({ ...part, id, data: "YQ==" });
  await send({ ...part, id, offset: 1, data: "YmM=" });
  await send({
    op: "finish",
    id,
    digest: createHash("sha256").update("abc").digest("hex"),
  });
  assert.equal(await readFile(paths[0], "utf8"), "abc");
  assert.deepEqual(await readdir(join(movies, "Clip")), ["Clip.mp4"]);
  await send(begin, 409);
});
