const fs = require("node:fs/promises"),
  path = require("node:path");
const { randomUUID } = require("node:crypto");
const files = require("./importer.cjs"),
  batch = require("./batch.cjs");
module.exports = function uploads(env = process.env) {
  const jobs = new Map();
  async function drop(job) {
    jobs.delete(job.id);
    await fs.unlink(job.temp).catch(() => {});
  }
  const timer = setInterval(() => {
    for (const j of jobs.values())
      if (!j.busy && Date.now() - j.time > 1800000) void drop(j);
  }, 60000);
  timer.unref();
  async function folders() {
    const result = [];
    for (const [type, name, key] of [
      ["movies", "Filmek", "MOVIES"],
      ["tvshows", "Sorozatok", "SERIES"],
      ["music", "Zene", "MUSIC"],
    ]) {
      const dir = env["HC_LIBRARY_" + key];
      if (!dir) continue;
      if (!path.isAbsolute(dir) || !(await fs.lstat(dir)).isDirectory())
        throw Error("Hibás médiamappa.");
      result.push({ type, name, location: await fs.realpath(dir) });
    }
    if (!result.length)
      throw Error("A szerveren nincs beállított importmappa.");
    return result;
  }
  function sourcesFor(rows) {
    if (!Array.isArray(rows) || !rows.length || rows.length > 1000)
      throw Error("Hibás fájllista.");
    const sources = new Map();
    for (const r of rows) {
      if (
        typeof r.file !== "string" ||
        r.file.length > 255 ||
        /[\\/]/.test(r.file) ||
        !Number.isSafeInteger(r.bytes) ||
        r.bytes < 1 ||
        typeof r.key !== "string"
      )
        throw Error("Hibás fájladat.");
      if (
        sources.has(r.key) ||
        !files.extensions.includes(path.extname(r.file).slice(1).toLowerCase())
      )
        throw Error("Ismétlődő vagy nem támogatott médiafájl.");
      sources.set(r.key, { file: r.file, key: r.key, bytes: r.bytes });
    }
    return sources;
  }
  async function plans(rows) {
    return batch.prepare(rows, sourcesFor(rows), await folders(), true);
  }
  return async function upload(owner, p, authorize, refresh) {
    if (p.owner !== owner) throw Error("A profil megváltozott.");
    if (["storage", "preview", "begin", "suggest"].includes(p.op)) {
      await authorize();
      if (p.op === "suggest")
        return {
          choices: [...sourcesFor(p.rows).values()].map((row) => ({
            ...row,
            ...files.suggest(row.file),
          })),
        };
      if (p.op === "storage") return files.storage(await folders());
      if (p.op === "preview")
        return { paths: (await plans(p.rows)).map((x) => x.dest) };
      if (jobs.size >= 16) throw Error("Túl sok feltöltés.");
      const [plan] = await plans([p.row]);
      if (plan.dest !== p.dest) throw Error("A cél megváltozott.");
      const dir = await files.directory(plan.root, plan.dest);
      const id = randomUUID(),
        temp = path.join(dir, "." + id + ".partial");
      await fs.writeFile(temp, "", { flag: "wx", mode: 0o600 });
      jobs.set(id, { ...plan, owner, temp, id, offset: 0, time: Date.now() });
      return { id };
    }
    const j = jobs.get(p.id);
    if (!j || j.owner !== owner || j.busy)
      throw Error("Nem elérhető feltöltés.");
    j.busy = true;
    try {
      if (p.op === "abort") {
        await drop(j);
        return { ok: true };
      }
      if (p.op === "chunk") {
        if (typeof p.data !== "string") throw Error("Hibás fájlrész.");
        const part = Buffer.from(p.data, "base64");
        if (
          !part.length ||
          part.length > 524288 ||
          j.offset !== p.offset ||
          j.offset + part.length > j.bytes
        )
          throw Error("Hibás fájlrész.");
        await fs.appendFile(j.temp, part);
        j.time = Date.now();
        j.offset += part.length;
        return { offset: j.offset };
      }
      if (p.op !== "finish" || j.offset !== j.bytes)
        throw Error("Hiányos feltöltés.");
      await authorize();
      if ((await files.digest(j.temp)) !== p.digest)
        throw Error("Eltérő ellenőrzőösszeg.");
      await files.directory(j.root, j.dest);
      await fs.link(j.temp, j.dest);
      await drop(j);
      const refreshed = await refresh().then(
        () => true,
        () => false,
      );
      return { ok: true, refreshed };
    } catch (e) {
      await drop(j);
      throw e;
    } finally {
      j.busy = false;
    }
  };
};
