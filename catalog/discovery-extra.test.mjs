import test from "node:test";
import assert from "node:assert/strict";
import tmdb from "./tmdb.cjs";
test("TV filters scope the region and subscription", async () => {
  await tmdb(
    {
      feed: "tv",
      filters: { provider: "8", genre: "18", rating: "7", year: "2025" },
    },
    "mock",
    async (url) => {
      const u = new URL(url);
      assert.equal(u.pathname, "/3/discover/tv");
      for (const [k, v] of Object.entries({
        watch_region: "HU",
        with_watch_providers: "8",
        with_genres: "18",
        "vote_average.gte": "7",
        first_air_date_year: "2025",
        with_watch_monetization_types: "flatrate",
      }))
        assert.equal(u.searchParams.get(k), v);
      return Response.json({ results: [] });
    },
  );
});
test("Details, episodes and invalid season requests", async () => {
  const d = await tmdb({ detail: "tv:7" }, "mock", async () =>
    Response.json({
      name: "Tulsa királya",
      original_name: "Tulsa King",
      genres: [{ name: "Drama" }],
      seasons: [{ season_number: 1 }],
      similar: { results: [{ name: "Series", id: 2 }] },
    }),
  );
  assert.equal(d.info.title, "Tulsa királya");
  assert.equal(d.info.originalTitle, "Tulsa King");
  assert.equal(d.info.similar[0].id, "tv:2");
  const r = await tmdb({ detail: "tv:7", season: 0 }, "mock", async (url) => {
    assert.equal(new URL(url).pathname, "/3/tv/7/season/0");
    return Response.json({ episodes: [{ episode_number: 1 }] });
  });
  assert.equal(r.episodes[0].n, 1);
  await assert.rejects(tmdb({ detail: "movie:7", season: 1 }, "mock"), /évad/);
});
