import test from "node:test";
import assert from "node:assert/strict";
import cast from "./cast.cjs";
const ip = "192.168.10.8",
  user = "u",
  id = "a".repeat(32);
const controller = {
  Id: "abcd",
  UserId: user,
  RemoteEndPoint: ip,
  Client: "Jellyfin for WebOS",
  SupportsRemoteControl: true,
};
const report = {
  ...controller,
  Id: "def",
  Client: "Jellyfin Web",
  SupportsRemoteControl: false,
  NowPlayingItem: { Id: id, RunTimeTicks: 100 },
  PlayState: { PositionTicks: 45 },
};
function fixture(list) {
  const sent = [];
  async function api(url, q, method) {
    if (method === "POST") {
      sent.push([url, q]);
      return;
    }
    return Response.json(
      q?.controllableByUserId
        ? list.filter((x) => x.SupportsRemoteControl)
        : list,
    );
  }
  return { api, sent };
}
test("LG control and progress can come from two separate sessions", async () => {
  const { api, sent } = fixture([
    controller,
    report,
    { ...report, RemoteEndPoint: "192.168.10.9" },
    { ...report, UserId: "other" },
  ]);
  const input = { id, ip, sessionId: controller.Id };
  const status = await cast(api, user, { ...input, command: "status" });
  assert.equal(status.playing, true);
  assert.equal(status.position, 45);
  await cast(api, user, { ...input, command: "PlayPause" });
  await cast(api, user, { ...input, command: "Stop" });
  assert.deepEqual(
    sent.map((x) => x[0]),
    ["/Sessions/abcd/Playing/PlayPause", "/Sessions/abcd/Playing/Stop"],
  );
});
test("Never select a different profile or control a different movie", async () => {
  const { api, sent } = fixture([controller, report]);
  assert.ok((await cast(api, "other", { ip, id, command: "PlayNow" })).waiting);
  assert.ok(
    (await cast(api, user, { ip: "192.168.10.9", id, command: "PlayNow" }))
      .waiting,
  );
  await assert.rejects(
    cast(api, user, {
      ip,
      id: "f".repeat(32),
      sessionId: "abcd",
      command: "Stop",
    }),
  );
  assert.equal(sent.length, 0);
});
test("Resume, track selection and queue", async () => {
  const { api, sent } = fixture([controller]);
  const next = "b".repeat(32);
  await cast(api, user, {
    ip,
    id,
    command: "PlayNow",
    position: 55,
    next,
    audioStreamIndex: 1,
    subtitleStreamIndex: -1,
  });
  assert.deepEqual(sent[0][1], {
    playCommand: "PlayNow",
    itemIds: id + "," + next,
    startPositionTicks: 55,
    audioStreamIndex: 1,
    subtitleStreamIndex: -1,
  });
});
