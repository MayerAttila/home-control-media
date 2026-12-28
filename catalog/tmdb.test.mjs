import test from "node:test";
import assert from "node:assert/strict";
import tmdb from "./tmdb.cjs";
test("Hungarian direct search, poster paths, filtering, bearer stays in headers", async () => {
  const r = await tmdb(
    { query: "film & tv" },
    "example",
    async (url, config) => {
      const u = new URL(url);
      assert.equal(u.origin, "https://api.themoviedb.org");
      assert.equal(u.pathname, "/3/search/multi");
      assert.equal(u.searchParams.get("query"), "film & tv");
      assert.equal(u.searchParams.get("language"), "hu-HU");
      assert.equal(config.headers.Authorization, "Bearer example");
      assert.equal(config.redirect, "error");
      assert.ok(!url.includes("example"));
      return Response.json({
        results: [
          {
            name: "A",
            media_type: "tv",
            id: 2,
            poster_path: "/art.jpg",
            first_air_date: "2020-01-03",
          },
          { name: "B", media_type: "person", id: 1 },
          { adult: true, id: 3, title: "C" },
        ],
      });
    },
  );
  assert.deepEqual(
    r.cards.map((c) => [c.id, c.poster, c.year]),
    [["tv:2", "/art.jpg", "2020"]],
  );
});
test("Invalid credentials rejected before saving", async () => {
  await assert.rejects(
    tmdb({}, "bad", async () => new Response(null, { status: 401 })),
    /elutasította/,
  );
});
test("API key and Hungarian trailer selection", async () => {
  const key = "a".repeat(32);
  const r = await tmdb({ trailer: "movie:42" }, key, async (url) => {
    assert.equal(new URL(url).searchParams.get("api_key"), key);
    return Response.json({
      results: ["en", "hu"].map((lang) => ({
        site: "YouTube",
        type: "Trailer",
        key: lang + "123456789",
        iso_639_1: lang,
      })),
    });
  });
  assert.equal(r.video, "hu123456789");
});
