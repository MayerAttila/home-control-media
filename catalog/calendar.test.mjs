import test from "node:test";
import assert from "node:assert/strict";
import tmdb from "./tmdb.cjs";
const movie = (dates) =>
  tmdb({ detail: "movie:1", upcoming: true }, "test", async (url) => {
    assert.equal(
      new URL(url).searchParams.get("append_to_response"),
      "release_dates",
    );
    return Response.json({
      release_date: "2026-03-01",
      release_dates: { results: [{ iso_3166_1: "HU", release_dates: dates }] },
    });
  });
test("Hungarian theatrical dates have priority over digital releases", async () => {
  assert.deepEqual(
    await movie([
      { type: 4, release_date: "2026-03-02" },
      { type: 3, release_date: "2026-03-05T00:00:00Z" },
    ]),
    { premiere: "2026-03-05", local: true },
  );
  assert.deepEqual(await movie([]), { premiere: "2026-03-01", local: false });
});
test("Aired episodes remain visible even after the next air date rolls over", async () => {
  const result = await tmdb(
    { detail: "tv:8", upcoming: true },
    "test",
    async () =>
      Response.json({
        last_episode_to_air: {
          season_number: 2,
          episode_number: 8,
          air_date: "2026-12-27",
        },
        next_episode_to_air: null,
        seasons: [{ season_number: 2, air_date: "2026-12-01" }],
      }),
  );
  assert.equal(result.last.episode, 8);
  assert.equal(result.next, null);
  assert.equal(result.seasons[0].n, 2);
});
