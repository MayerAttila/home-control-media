module.exports = async function storage(api, userId) {
  const { Libraries } = await (await api("/System/Info/Storage")).json();
  const disks = new Map(),
    folders = [];
  const valid = (n) => Number.isSafeInteger(n) && n >= 0;
  for (const lib of Libraries || []) {
    for (const f of lib.Folders || []) {
      const location = f.Path?.replace(/\/+$/, "");
      if (
        !location ||
        !valid(f.FreeSpace) ||
        !valid(f.UsedSpace) ||
        !(f.FreeSpace + f.UsedSpace)
      )
        continue;
      // The Jetson mounts one volume under three different container paths.
      const shared =
        /^\/data\/(movies|series|music)$/.test(location) &&
        f.DeviceId === location;
      const total = f.FreeSpace + f.UsedSpace;
      const key = shared ? "media:" + total : f.DeviceId || location;
      if (!disks.has(key))
        disks.set(key, {
          drive: shared ? "Jellyfin HDD" : key,
          total,
          free: f.FreeSpace,
          used: 0,
        });
      folders.push({ location, name: lib.Name, type: "media", bytes: 0, key });
    }
  }
  if (!folders.length) throw Error("A Jellyfin nem adott tárhelyadatot.");
  folders.sort((a, b) => b.location.length - a.location.length);
  const seen = new Set();
  for (let startIndex = 0; ;) {
    const { Items, TotalRecordCount } = await (
      await api("/Items", {
        userId,
        recursive: true,
        mediaTypes: "Video,Audio",
        fields: "Path,MediaSources",
        enableImages: false,
        enableUserData: false,
        startIndex,
        limit: 200,
      })
    ).json();
    for (const item of Items) {
      for (const src of item.MediaSources || []) {
        const path = src.Path || item.Path;
        if (!path || seen.has(path) || !valid(src.Size)) continue;
        const folder = folders.find((f) => path.startsWith(f.location + "/"));
        if (!folder) continue;
        seen.add(path);
        folder.bytes += src.Size;
        disks.get(folder.key).used += src.Size;
      }
    }
    startIndex += Items.length;
    if (
      !Items.length ||
      !Number.isFinite(TotalRecordCount) ||
      startIndex >= TotalRecordCount
    )
      break;
  }
  return {
    disks: [...disks.values()],
    folders: folders.map(({ key, ...folder }) => folder),
    readOnly: true,
  };
};
