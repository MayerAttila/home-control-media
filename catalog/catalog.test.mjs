import test from "node:test";
import assert from "node:assert/strict";
import server from "./http.cjs";
import catalog from "./catalog.cjs";

test("Combined upcoming movies and series, no token reflection", async () => {
  const token = "never-echo-token";
  const result = await catalog({ feed: "soon" }, { token }, async (url) => {
    const tv = url.includes("discover/tv");
    return Response.json({
      results: [
        tv
          ? { id: 2, name: "Series", first_air_date: "2026-03-01" }
          : { id: 1, title: "Movie", release_date: "2027-01-03" },
      ],
    });
  });
  assert.deepEqual(
    result.cards.map((x) => x.id),
    ["tv:2", "movie:1"],
  );
  assert.ok(!JSON.stringify(result).includes(token));
  const failure = await catalog({}, { token }, async () => {
    throw Error(token);
  });
  assert.ok(failure.error && !failure.error.includes(token));
});
test("Catalog listener accepts only internal authorization and server-side keys", async (t) => {
  const key = "x".repeat(40);
  let calls = 0;
  const srv = server(
    { HC_MEDIA_TOKEN: key, HC_TMDB_TOKEN: "server-token" },
    async (url, opts) => {
      calls++;
      assert.equal(opts.headers.Authorization, "Bearer server-token");
      return Response.json({ results: [] });
    },
  );
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => srv.close());
  const request = (token) =>
    fetch("http://127.0.0.1:" + srv.address().port + "/media/catalog", {
      method: "POST",
      headers: { Authorization: "Bearer " + token },
      body: JSON.stringify({ token: "ignored" }),
    });
  assert.equal((await request("bad")).status, 401);
  const result = await (await request(key)).json();
  assert.deepEqual(result.cards, []);
  assert.equal(calls, 1);
});
test("No provider gives a demo or offline calendar without network", async () => {
  assert.deepEqual(await catalog({}, {}, () => assert.fail()), { demo: true });
  assert.deepEqual(
    await catalog({ detail: "tv:42", upcoming: true }, {}, () => assert.fail()),
    { offline: true },
  );
});
