const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const video = "mp4 mkv avi mov webm m4v ts mpeg mpg wmv flv m2ts".split(" ");
const music = "flac mp3 wav ogg m4a aac opus wma".split(" ");
const extensions = [...video, ...music];
const types = { movies: "Filmek", tvshows: "Sorozatok", music: "Zene" };
async function libraries(root) {
  const folders = [];
  for (const dir of await fs.readdir(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const base = path.join(root, dir.name),
      files = await fs.readdir(base);
    const type = Object.keys(types).find((k) =>
      files.includes(k + ".collection"),
    );
    if (!type) continue;
    for (const file of files.filter((f) => f.endsWith(".mblink"))) {
      const location = (await fs.readFile(path.join(base, file), "utf8"))
        .replace(/^\uFEFF/, "")
        .trim();
      if (path.isAbsolute(location) && !location.startsWith("\\\\"))
        folders.push({ name: dir.name, type, location });
    }
  }
  return folders;
}
async function size(root) {
  let bytes = 0;
  const dir = await fs.opendir(root);
  for await (const entry of dir) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) bytes += await size(file);
    else if (entry.isFile())
      bytes += (await fs.stat(file, { bigint: false })).size;
  }
  return bytes;
}
async function storage(folders) {
  const disks = new Map();
  for (const f of folders) {
    try {
      const stat = await fs.stat(f.location);
      const disk = await fs.statfs(f.location);
      const d = disks.get(stat.dev) || {
        drive: path.parse(f.location).root,
        total: disk.blocks * disk.bsize,
        free: disk.bavail * disk.bsize,
        used: 0,
      };
      disks.set(stat.dev, d);
      f.bytes = await size(f.location);
      d.used += f.bytes;
    } catch {
      f.unavailable = true;
    }
  }
  return { disks: [...disks.values()], folders };
}
function suggest(file) {
  const ext = path.extname(file),
    stem = path.basename(file, ext);
  if (music.includes(ext.slice(1).toLowerCase()))
    return { title: stem, type: "music", season: 1, episode: 1 };
  const parent = path.basename(path.dirname(file));
  const folderSeason = parent.match(/^(?:season|s|évad)[ ._-]*(\d{1,3})$/i);
  const series = folderSeason
    ? path.basename(path.dirname(path.dirname(file)))
    : parent;
  const ep = stem.match(
    /S(\d{1,3})[ ._-]*E(\d{1,4})|(?:^|[ ._-])(\d{1,2})x(\d{1,3})(?!\d)/i,
  );
  const simple =
    folderSeason &&
    stem.match(/^(?:e(?:p(?:isode)?)?[ ._-]*)?(\d{1,3})(?!\d)/i);
  const clean = (s) =>
    s
      .replace(/[._]+/g, " ")
      .replace(/\b(?:2160p|1080p|720p|480p|bluray|webrip|web-dl|hdtv)\b.*/i, "")
      .trim()
      .replace(/[- ]+$/, "");
  if (ep || simple)
    return {
      title: clean(ep ? stem.slice(0, ep.index) : "") || clean(series) || stem,
      type: "tvshows",
      season: Number(ep?.[1] ?? ep?.[3] ?? folderSeason?.[1] ?? 1),
      episode: Number(ep?.[2] ?? ep?.[4] ?? simple?.[1]),
    };
  let title = clean(stem);
  const year = /^(.+?)[ ._-]+\(?((?:19|20)\d{2})\)?(?:\b|$)/;
  const parentMatch = clean(parent).match(year);
  const normalize = (s) => s.toLowerCase().replace(/[^\p{L}\d]/gu, "");
  const match =
    title.match(year) ||
    (parentMatch && normalize(parentMatch[1]) === normalize(title)
      ? parentMatch
      : null);
  if (match) title = match[1].trim() + " (" + match[2] + ")";
  return { title: title || stem, type: "movies", season: 1, episode: 1 };
}
function plan(file, folder, { title, season, episode }) {
  const ext = path.extname(file),
    suffix = ext.slice(1).toLowerCase();
  if (
    !extensions.includes(suffix) ||
    !Object.hasOwn(types, folder.type) ||
    music.includes(suffix) !== (folder.type === "music")
  )
    throw Error("A fájl nem illik a könyvtárba.");
  if (
    typeof title !== "string" ||
    !title.trim() ||
    title !== title.trim() ||
    title.length > 160 ||
    /[<>:"/\\|?*\x00-\x1f.]$|[<>:"/\\|?*\x00-\x1f]/.test(title) ||
    /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(title)
  )
    throw Error("Érvénytelen cím. Ellenőrizd a fájlnevet.");
  const parts = [];
  if (folder.type === "tvshows") {
    if (
      !Number.isInteger(season) ||
      season < 0 ||
      season > 999 ||
      !Number.isInteger(episode) ||
      episode < 1 ||
      episode > 9999
    )
      throw Error("Ellenőrizd az évadot és az epizódot.");
    const s = String(season).padStart(2, "0"),
      e = String(episode).padStart(2, "0");
    parts.push(title, "Season " + s, title + " S" + s + "E" + e + ext);
  } else if (folder.type === "movies") parts.push(title, title + ext);
  else parts.push(title + ext);
  return path.join(folder.location, ...parts);
}
async function fingerprint(file) {
  const s = await fs.lstat(file, { bigint: true });
  if (!s.isFile() || s.size === 0n) throw Error("Válassz nem üres médiafájlt.");
  return {
    identity: [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("-"),
    bytes: Number(s.size),
  };
}
async function digest(file) {
  const hash = createHash("sha256");
  for await (const chunk of require("node:fs").createReadStream(file))
    hash.update(chunk);
  return hash.digest("hex");
}
async function directory(root, dest) {
  let dir = root;
  const relative = path.relative(root, dest);
  if (path.isAbsolute(relative) || relative.split(path.sep).includes(".."))
    throw Error("Érvénytelen cél.");
  for (const part of relative.split(path.sep).slice(0, -1)) {
    dir = path.join(dir, part);
    try {
      await fs.mkdir(dir);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    if (!(await fs.lstat(dir)).isDirectory())
      throw Error("A célmappa nem használható.");
  }
  return dir;
}
async function move(source, identity, root, dest) {
  const unchanged = async () => {
    if ((await fingerprint(source)).identity !== identity)
      throw Error("A forrás megváltozott. Válaszd ki újra.");
  };
  await unchanged();
  const dir = await directory(root, dest);
  const temp = path.join(dir, "." + randomUUID() + ".partial");
  try {
    await fs.copyFile(source, temp, fs.constants.COPYFILE_EXCL);
    const [a, b] = await Promise.all([digest(source), digest(temp)]);
    if (a !== b) throw Error("A másolat eltér az eredetitől.");
    await unchanged();
    await fs.link(temp, dest);
  } finally {
    await fs.unlink(temp).catch(() => {});
  }
  try {
    await unchanged();
    await fs.unlink(source);
    return true;
  } catch {
    return false;
  }
}
module.exports = {
  directory,
  digest,
  libraries,
  storage,
  suggest,
  plan,
  move,
  fingerprint,
  extensions,
};
