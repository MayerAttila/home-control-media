const http = require("node:http");
const fs = require("node:fs/promises");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { timingSafeEqual, createHash } = require("node:crypto");
const create = require("./service.cjs");

function serve(key, resolve) {
  if (!key || key.length < 32) throw Error("Hiányzó Media kulcs.");
  const auth = Buffer.from("Bearer " + key);
  return http.createServer({ requestTimeout: 10000 }, async (req, res) => {
    const incoming = Buffer.from(req.headers.authorization || "");
    const client = req.headers["x-hc-client"];
    const fail = (status) => {
      if (res.headersSent) res.destroy();
      else res.writeHead(status).end();
    };
    res.setHeader("cache-control", "no-store");
    if (
      req.headers.origin ||
      incoming.length !== auth.length ||
      !timingSafeEqual(incoming, auth) ||
      !/^[a-f0-9]{64}$/.test(client || "")
    )
      return fail(401);
    try {
      const url = new URL(req.url, "http://localhost");
      if (
        req.method === "GET" &&
        /^\/media\/video\/[a-f0-9]{32}$/i.test(url.pathname)
      ) {
        const ctrl = new AbortController();
        res.on("close", () => ctrl.abort());
        const response = await (
          await resolve(client)
        ).stream(
          new Request(
            "hcvideo://library/" + url.pathname.split("/").pop() + url.search,
            {
              headers: req.headers.range ? { range: req.headers.range } : {},
              signal: ctrl.signal,
            },
          ),
        );
        res.writeHead(response.status, Object.fromEntries(response.headers));
        if (!response.body) return res.end();
        return await pipeline(Readable.fromWeb(response.body), res);
      }
      if (req.method !== "POST" || req.url !== "/media/jellyfin")
        return fail(404);
      if (!(Number(req.headers["content-length"]) <= 1048576)) return fail(413);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { action, input } = JSON.parse(Buffer.concat(chunks).toString());
      if (
        !["personal", "libraryUpload"].includes(action) &&
        Number(req.headers["content-length"]) > 4096
      )
        return fail(413);
      const result = await (await resolve(client)).request(action, input);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(result));
    } catch {
      fail(502);
    }
  });
}
module.exports = serve;

if (process.parentPort) {
  const port = process.parentPort;
  port.once("message", ({ data }) => {
    const { initial, key } = data;
    let counter = 0;
    const save = (value) =>
      new Promise((resolve, reject) => {
        const id = ++counter;
        const timer = setTimeout(() => {
          port.off("message", done);
          reject(Error("A profil mentése lejárt."));
        }, 8000);
        function done({ data }) {
          if (data.id !== id) return;
          clearTimeout(timer);
          port.off("message", done);
          if (data.ok) resolve();
          else reject(Error("Nem sikerült titkosítva menteni a profilt."));
        }
        port.on("message", done);
        port.postMessage({ id, value });
      });
    const catalog = (query) =>
      new Promise((resolve) => {
        const lookup = ++counter;
        function done({ data }) {
          if (data.lookup === lookup) finish(data.result);
        }
        function finish(value) {
          clearTimeout(timer);
          port.off("message", done);
          resolve(value);
        }
        const timer = setTimeout(() => finish({ offline: true }), 30000);
        port.on("message", done);
        port.postMessage({ lookup, query });
      });
    const instance = create({
      base: data.serverUrl,
      publicUrl: data.serverUrl,
      initial,
      save,
      personal: require("./personal.cjs")(data.dir, catalog),
    });
    const server = serve(key, () => instance);
    server.listen(0, "127.0.0.1", () =>
      port.postMessage({ port: server.address().port }),
    );
  });
} else if (require.main === module) {
  const dir = path.resolve("profiles");
  const uploads = require("./uploads.cjs")();
  const sessions = new Map();
  const publicUrl =
    process.env.HC_JELLYFIN_PUBLIC_URL || "http://127.0.0.1:8096";
  if (!/^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?$/.test(publicUrl))
    throw Error("Hibás Jellyfin-cím.");
  const personal = require("./personal.cjs")(
    path.resolve("personal"),
    async (query) => {
      const response = await fetch("http://127.0.0.1:8789/media/catalog", {
        method: "POST",
        headers: {
          authorization: "Bearer " + process.env.HC_MEDIA_TOKEN,
          "content-type": "application/json",
        },
        body: JSON.stringify(query),
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) throw Error("Catalog offline");
      return response.json();
    },
  );
  async function load(id) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, id + ".json");
    let initial;
    try {
      initial = JSON.parse(await fs.readFile(file, "utf8"));
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    return create({
      initial,
      publicUrl,
      uploads,
      personal,
      async save(data) {
        await fs.writeFile(file + ".tmp", JSON.stringify(data), {
          mode: 0o600,
        });
        await fs.rename(file + ".tmp", file);
      },
    });
  }
  function session(id) {
    if (!sessions.has(id)) {
      if (sessions.size >= 128) throw Error("Too many clients");
      sessions.set(
        id,
        load(id).catch((e) => {
          sessions.delete(id);
          throw e;
        }),
      );
    }
    return sessions.get(id);
  }
  serve(process.env.HC_MEDIA_TOKEN, (id) =>
    session(createHash("sha256").update(id).digest("hex")),
  ).listen(8790, "127.0.0.1");
  function tick() {
    for (const task of sessions.values())
      task
        .then((x) => x.tick())
        .catch(() => console.warn("Profile scan failed"));
  }
  fs.readdir(dir)
    .then((files) => {
      for (const file of files)
        if (/^[a-f0-9]{64}[.]json$/.test(file))
          session(file.slice(0, 64)).catch(() => {});
      tick();
    })
    .catch(() => {});
  setInterval(tick, 60000).unref();
}
