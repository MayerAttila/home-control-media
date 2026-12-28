import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import uploads from "./uploads.cjs";
test("Account binding, checksum failure, abort, collision and destination checks", async (t) => {
  const location = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), "hc-upload-")),
  );
  t.after(() => fs.rm(location, { recursive: true, force: true }));
  const handler = uploads({ HC_LIBRARY_MOVIES: location });
  const call = (op, input = {}, owner = "a") =>
    handler(
      owner,
      { op, owner, ...input },
      async () => {},
      async () => {},
    );
  const row = { key: "one", file: "a.mp4", bytes: 3, title: "Film", location };
  await assert.rejects(
    handler("a", { op: "storage", owner: "a" }, async () => {
      throw Error("Denied");
    }),
    /Denied/,
  );
  await assert.rejects(call("preview", { rows: [{ ...row, title: "../x" }] }));
  const { choices } = await call("suggest", {
    rows: [{ ...row, file: "Example.S02E03.mkv" }],
  });
  assert.equal(choices[0].season, 2);
  assert.equal(choices[0].episode, 3);
  await assert.rejects(
    call("suggest", { rows: [{ ...row, file: "../bad.mkv" }] }),
  );
  const {
    paths: [dest],
  } = await call("preview", { rows: [row] });
  const begin = () => call("begin", { row, dest });
  const { id } = await begin();
  await assert.rejects(call("abort", { id }, "b"));
  await call("chunk", { id, data: "YWJj", offset: 0 });
  await assert.rejects(call("finish", { id, digest: "invalid" }));
  await assert.rejects(fs.stat(dest));
  const next = await begin();
  await call("abort", next);
  assert.deepEqual(await fs.readdir(path.dirname(dest)), []);
  await fs.writeFile(dest, "original");
  await assert.rejects(begin());
  assert.equal(await fs.readFile(dest, "utf8"), "original");
});
