// Loopback receiver. Only the authenticated gateway may submit batches.
const { createServer } = require("node:http");
const { timingSafeEqual } = require("node:crypto");
const { volume } = require("./ssh-import.cjs");
const uploads = require("./uploads.cjs");

function receiver(token, owner, check = volume) {
  if (!/^[a-f0-9]{64}$/.test(token) || !/^[a-f0-9]{32}$/.test(owner))
    throw Error("Missing pairing");
  const expected = Buffer.from("Bearer " + token);
  let upload;
  return createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(body));
    };
    const auth = Buffer.from(req.headers.authorization || "");
    if (
      req.headers.origin ||
      auth.length !== expected.length ||
      !timingSafeEqual(auth, expected)
    )
      return send(401, { error: "Unauthorized" });
    if (
      req.url !== "/media/import" ||
      req.method !== "POST" ||
      !(Number(req.headers["content-length"]) <= 2097152) ||
      req.headers["transfer-encoding"]
    )
      return send(400, { error: "Hibás feltöltési kérés." });
    try {
      const chunks = [];
      for await (const part of req) chunks.push(part);
      const p = JSON.parse(Buffer.concat(chunks).toString());
      if (
        p.owner !== owner ||
        !["preview", "begin", "chunk", "finish", "abort"].includes(p.op)
      )
        return send(403, {
          error: "A feltöltéshez a párosított adminprofil szükséges.",
        });
      if (!upload || ["preview", "begin"].includes(p.op)) {
        const dirs = check();
        upload ??= uploads(dirs);
        function map(row) {
          const location = Object.values(dirs).find(
            (dir) => "/data/" + require("node:path").basename(dir) === row.location,
          );
          if (!location) throw Error("Ismeretlen célkönyvtár.");
          return { ...row, location };
        }
        if (p.op === "preview") p.rows = p.rows.map(map);
        if (p.op === "begin") p.row = map(p.row);
      }
      const result = await upload(
        owner,
        p,
        async () => check(),
        async () => true,
      );
      return send(200, result);
    } catch (e) {
      return send(409, {
        error:
          e.code || e instanceof SyntaxError || e instanceof TypeError
            ? "A feltöltés sikertelen."
            : e.message,
      });
    }
  });
}
module.exports = receiver;
if (require.main === module) {
  process.umask(0o077);
  receiver(process.env.HC_MEDIA_TOKEN, process.env.HC_IMPORT_OWNER).listen(
    8792,
    "127.0.0.1",
  );
}
