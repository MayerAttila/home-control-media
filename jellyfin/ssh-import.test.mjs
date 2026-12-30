import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import run from "./ssh-import.cjs";

test(
  "Disconnection removes incomplete uploads and rejects unknown library paths",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "hc-ssh-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const movies = join(root, "movies");
    await mkdir(movies);
    const check = () => ({ HC_LIBRARY_MOVIES: movies });
    const row = {
      key: "m",
      file: "clip.mp4",
      bytes: 3,
      title: "Clip",
      location: "/data/movies",
    };
    function channel() {
      const input = new PassThrough(),
        output = new PassThrough();
      const stream = createInterface({ input: output })[Symbol.asyncIterator]();
      const done = run(input, output, check);
      return {
        async send(p) {
          input.write(JSON.stringify({ owner: "admin", ...p }) + "\n");
          return JSON.parse((await stream.next()).value);
        },
        async close() {
          input.end();
          await done;
          output.end();
        },
      };
    }
    const a = channel();
    const { paths } = await a.send({ op: "preview", rows: [row] });
    const { id } = await a.send({ op: "begin", row, dest: paths[0] });
    assert.ok(id);
    assert.deepEqual(
      await a.send({ op: "chunk", id, offset: 0, data: "YQ==" }),
      { offset: 1 },
    );
    await a.close();
    assert.deepEqual(await readdir(join(movies, "Clip")), []);
    const b = channel();
    assert.match(
      (await b.send({ op: "preview", rows: [{ ...row, location: "/tmp" }] }))
        .error,
      /célkönyvtár/,
    );
    await b.close();
  },
);
