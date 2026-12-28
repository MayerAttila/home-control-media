import test from "node:test";
import assert from "node:assert/strict";
import discover from "./discover.cjs";
test("Offline catalog never calls Seerr", async () =>
  assert.deepEqual(await discover({}, "", () => assert.fail()), {
    demo: true,
  }));
test("Seerr search keeps movie and TV IDs separate", async () => {
  const { cards } = await discover(
    { query: "film & tv" },
    "example",
    async (url, opts) => {
      assert.equal(new URL(url).searchParams.get("query"), "film & tv");
      assert.equal(opts.redirect, "error");
      assert.equal(opts.headers["X-Api-Key"], "example");
      return Response.json({
        results: [
          { id: 3, title: "A" },
          { mediaType: "tv", id: 3, name: "B" },
          { mediaType: "person", id: 4, name: "C" },
        ],
      });
    },
  );
  assert.deepEqual(
    cards.map((x) => x.id),
    ["movie:3", "tv:3"],
  );
});
test("Only validated trailer IDs are returned", async () => {
  await assert.rejects(discover({ trailer: "../" }, "example"));
  const r = await discover({ trailer: "tv:42" }, "example", async () =>
    Response.json({
      relatedVideos: [{ site: "YouTube", type: "Trailer", key: "https://bad" }],
    }),
  );
  assert.equal(r.video, undefined);
});
