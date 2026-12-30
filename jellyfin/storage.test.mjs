import test from "node:test";
import assert from "node:assert/strict";
import storage from "./storage.cjs";

test("Count one Jetson HDD across mounts and each media path once", async () => {
  const libraries = ["movies", "series", "music"].map((name) => ({
    Name: name,
    Folders: [
      {
        Path: "/data/" + name,
        DeviceId: "/data/" + name,
        FreeSpace: 60,
        UsedSpace: 40,
      },
    ],
  }));
  const movie = { Path: "/data/movies/x.mkv", MediaSources: [{ Size: 12 }] };
  const page = [
    movie,
    movie,
    { MediaSources: [{ Path: "/data/series/y.mkv", Size: 20 }] },
  ];
  const api = async (route, p) => {
    if (route === "/System/Info/Storage")
      return Response.json({ Libraries: libraries });
    assert.equal(route, "/Items");
    assert.equal(p.userId, "profile");
    return Response.json({
      Items: page.slice(p.startIndex, p.startIndex + 2),
      TotalRecordCount: 3,
    });
  };
  const result = await storage(api, "profile");
  assert.deepEqual(result.disks, [
    { drive: "Jellyfin HDD", free: 60, total: 100, used: 32 },
  ]);
  assert.deepEqual(
    result.folders.map((f) => f.bytes),
    [12, 20, 0],
  );
  assert.equal(result.readOnly, true);
});
test("Missing disk data never falls back to local storage", async () => {
  await assert.rejects(
    storage(async () => Response.json({ Libraries: [] }), "profile"),
    /tárhelyadatot/,
  );
});
