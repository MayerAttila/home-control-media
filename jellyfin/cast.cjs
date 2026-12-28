const { isIPv4 } = require("node:net");
function same(a, b) {
  return (
    String(a || "")
      .replaceAll("-", "")
      .toLowerCase() ===
    String(b || "")
      .replaceAll("-", "")
      .toLowerCase()
  );
}
function target(sessions, ip, userId) {
  const matches = sessions.filter(
    (s) =>
      same(s.UserId, userId) &&
      s.IsActive !== false &&
      s.SupportsRemoteControl &&
      s.RemoteEndPoint?.replace(/^::ffff:/, "").split(":")[0] === ip &&
      s.Id &&
      /^[a-f0-9-]+$/i.test(s.Id),
  );
  return matches.length === 1 ? matches[0] : null;
}
const issued = new Map();
async function cast(api, userId, p) {
  if (!isIPv4(p.ip) || !userId) throw Error("Válassz tévét.");
  const sessions = await (
    await api("/Sessions", {
      controllableByUserId: userId,
    })
  ).json();
  const s = target(sessions, p.ip, userId);
  if (!s || (p.sessionId && p.sessionId !== s.Id)) return { waiting: true };
  const route = "/Sessions/" + s.Id + "/Playing";
  // LG sends commands through webOS and playback reports through its embedded Web client.
  let state = s;
  if (s.Client === "Jellyfin for WebOS" && !s.NowPlayingItem) {
    const reports = (await (await api("/Sessions")).json()).filter(
      (x) =>
        x.Client === "Jellyfin Web" &&
        same(x.UserId, userId) &&
        x.RemoteEndPoint?.replace(/^::ffff:/, "").split(":")[0] === p.ip &&
        x.NowPlayingItem,
    );
    if (reports.length === 1) state = reports[0];
    if (reports.length > 1) throw Error("Több lejátszás fut ezen a tévén.");
  }
  const queue = state.NowPlayingQueue || [];
  const activeItem =
    state.NowPlayingItem?.Id ||
    state.PlayState?.ItemId ||
    queue.find(
      (x) => state.PlaylistItemId && x.PlaylistItemId === state.PlaylistItemId,
    )?.Id;
  const prior = issued.get(s.Id);
  const recent =
    prior &&
    prior.id === p.id &&
    prior.user === userId &&
    Date.now() - prior.time < 90000;
  const playing =
    (!!p.id && same(activeItem, p.id)) ||
    !!(
      !activeItem &&
      recent &&
      queue.length === 1 &&
      same(queue[0].Id, p.id) &&
      state.PlayState?.PositionTicks != null
    );
  const unconfirmed = !activeItem && !playing && recent;

  if (p.command === "PlayNow") {
    const query = {
      playCommand: "PlayNow",
      itemIds: p.id,
      startPositionTicks:
        Number.isSafeInteger(p.position) && p.position >= 0 ? p.position : 0,
    };
    for (const k of ["audioStreamIndex", "subtitleStreamIndex"])
      if (Number.isInteger(p[k]) && p[k] >= -1) query[k] = p[k];
    if (p.next && /^[a-f0-9]{32}$/i.test(p.next)) query.itemIds += "," + p.next;
    await api(route, query, "POST");
    issued.set(s.Id, { id: p.id, time: Date.now(), user: userId });
  } else if (p.command !== "status") {
    if (
      !["PlayPause", "Stop", "Seek", "NextTrack"].includes(p.command) ||
      (!playing && !(p.command === "Stop" && unconfirmed)) ||
      p.sessionId !== s.Id
    )
      throw Error("A tévén már nem ez a videó fut.");
    const query = {};
    if (p.command === "Seek") {
      if (!Number.isSafeInteger(p.position) || p.position < 0)
        throw Error("Hibás időpont.");
      query.seekPositionTicks = p.position;
    }
    await api(route + "/" + p.command, query, "POST");
    if (p.command === "Stop") issued.delete(s.Id);
  }
  return {
    sessionId: s.Id,
    playing,
    position: state.PlayState?.PositionTicks || 0,
    paused: !!state.PlayState?.IsPaused,
    duration: state.NowPlayingItem?.RunTimeTicks || 0,
    current: activeItem,
    title: [state.NowPlayingItem?.SeriesName, state.NowPlayingItem?.Name]
      .filter(Boolean)
      .join(" · "),
    unconfirmed: !!unconfirmed,
  };
}
module.exports = cast;
module.exports.target = target;
