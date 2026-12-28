const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const files = require("./importer.cjs");

async function collect(paths, directory = false) {
  const sources = new Map(),
    choices = [],
    seen = new Set();
  async function add(file) {
    const id = path.resolve(file).toLowerCase();
    if (
      seen.has(id) ||
      !files.extensions.includes(path.extname(file).slice(1).toLowerCase())
    )
      return;
    seen.add(id);
    const { identity, bytes } = await files.fingerprint(file);
    const key = randomUUID();
    sources.set(key, { file, identity, bytes, key });
    choices.push({
      ...files.suggest(file),
      key,
      bytes,
      file: directory ? path.relative(paths[0], file) : path.basename(file),
    });
  }
  async function walk(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) await add(file);
    }
  }
  if (directory) await walk(paths[0]);
  else for (const file of paths) await add(file);
  if (!choices.length) throw Error("Nem található támogatott médiafájl.");
  choices.sort((a, b) => a.file.localeCompare(b.file, "hu", { numeric: true }));
  return { choices, sources };
}
async function prepare(rows, sources, folders, remote = false) {
  if (!Array.isArray(rows) || !rows.length || !sources)
    throw Error("Válaszd ki újra a fájlokat.");
  const plans = [],
    keys = new Set(),
    targets = new Set(),
    disks = new Map();
  for (const row of rows) {
    const source = sources.get(row.key);
    if (!source || keys.has(row.key))
      throw Error("Érvénytelen kijelölés. Válaszd ki újra a fájlokat.");
    keys.add(row.key);
    const folder = folders.find((f) => f.location === row.location);
    if (!folder) throw Error("Válassz célkönyvtárat minden fájlhoz.");
    const dest = files.plan(source.file, folder, row);
    const target = dest.normalize("NFC").toLowerCase();
    if (targets.has(target))
      throw Error(
        "Két fájl célja azonos. Ellenőrizd a címet és az epizódszámot: " + dest,
      );
    targets.add(target);
    try {
      await fs.lstat(dest);
      throw Error("A célfájl már létezik: " + dest);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    if (
      !remote &&
      (await files.fingerprint(source.file)).identity !== source.identity
    )
      throw Error("A forrás megváltozott: " + source.file);
    const root = folder.location;
    const { dev } = await fs.stat(root);
    const disk = await fs.statfs(root);
    const bytes = (disks.get(dev) || 0) + source.bytes;
    disks.set(dev, bytes);
    if (bytes > disk.bavail * disk.bsize)
      throw Error("Nincs elég szabad tárhely: " + root);
    plans.push({ ...source, root, dest });
  }
  return plans;
}
async function execute(plans, progress) {
  const finished = [],
    retained = [];
  let error;
  for (const plan of plans) {
    progress?.(finished.length + 1, plans.length);
    try {
      const moved = await files.move(
        plan.file,
        plan.identity,
        plan.root,
        plan.dest,
      );
      if (!moved) retained.push(path.basename(plan.file));
      finished.push(plan.key);
    } catch (e) {
      error =
        "Az import megállt ennél a fájlnál: " +
        path.basename(plan.file) +
        " · " +
        (e.code || e.message);
      break;
    }
  }
  return { finished, retained, error };
}
module.exports = { collect, prepare, execute };
