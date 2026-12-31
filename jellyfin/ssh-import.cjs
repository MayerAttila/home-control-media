// One SSH channel per preview or confirmed batch. No listening socket.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const { createInterface } = require("node:readline");
const uploads = require("./uploads.cjs");

function volume() {
  const env = Object.fromEntries(
    fs
      .readFileSync("/etc/home-control-media.env", "utf8")
      .trim()
      .split(/\r?\n/)
      .map((x) => x.split("=")),
  );
  const root = "/mnt/media/home-control";
  const uuid = execFileSync(
    "findmnt",
    ["-rn", "-M", "/mnt/media", "-o", "UUID"],
    { encoding: "utf8" },
  ).trim();
  if (
    !uuid ||
    env.MEDIA_MOUNT !== "/mnt/media" ||
    uuid !== env.MEDIA_UUID ||
    fs.realpathSync(root) !== root ||
    fs.readFileSync(root + "/.home-control-volume", "utf8").trim() !== uuid
  )
    throw Error("A médiameghajtó nincs csatolva.");
  const dev = fs.statSync("/mnt/media").dev;
  if (dev === fs.statSync("/").dev) throw Error("Hibás médiameghajtó.");
  const paths = {};
  for (const name of ["movies", "series", "music"]) {
    const dir = root + "/" + name;
    if (fs.realpathSync(dir) !== dir || fs.statSync(dir).dev !== dev)
      throw Error("Eltérő célmeghajtó.");
    paths["HC_LIBRARY_" + name.toUpperCase()] = dir;
  }
  return paths;
}
async function run(input, output, check = volume) {
  process.umask(0o077);
  const dirs = check(),
    upload = uploads(dirs);
  const lines = createInterface({ input, crlfDelay: Infinity });
  const ok = async () => true;
  let current;
  const row = (r) => {
    const location = Object.values(dirs).find(
      (dir) => "/data/" + dir.split("/").pop() === r.location,
    );
    if (!location) throw Error("Ismeretlen célkönyvtár.");
    return { ...r, location };
  };
  async function cleanup() {
    if (current)
      await upload(current.owner, { ...current, op: "abort" }, ok, ok).catch(
        () => {},
      );
  }
  try {
    for await (const line of lines) {
      try {
        if (line.length > 2097152) throw Error("Túl nagy kérés.");
        const p = JSON.parse(line);
        if (
          !["preview", "begin", "chunk", "finish", "abort"].includes(p.op) ||
          typeof p.owner !== "string" ||
          !p.owner
        )
          throw Error("Hibás feltöltési kérés.");
        if (p.op === "preview") p.rows = p.rows.map(row);
        if (p.op === "begin") {
          if (current) throw Error("Folyamatban lévő feltöltés.");
          p.row = row(p.row);
        }
        const result = await upload(p.owner, p, async () => check(), ok);
        if (p.op === "begin") current = { id: result.id, owner: p.owner };
        if (p.op === "finish" || p.op === "abort") current = null;
        output.write(JSON.stringify(result) + "\n");
      } catch (e) {
        output.write(
          JSON.stringify({
            error: e.code
              ? "Ellenőrizd a HDD-t és az írási jogosultságot."
              : e.message,
          }) + "\n",
        );
        break;
      }
    }
  } finally {
    await cleanup();
    lines.close();
  }
}
module.exports = run;
module.exports.volume = volume;
if (require.main === module)
  run(process.stdin, process.stdout).catch(() => {
    process.exitCode = 1;
  });
