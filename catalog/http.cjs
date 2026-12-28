const http = require("node:http");
const { timingSafeEqual } = require("node:crypto");
const catalog = require("./catalog.cjs");

function server(
  { HC_MEDIA_TOKEN: key, HC_TMDB_TOKEN: token, SEERR_API_KEY: seerrKey },
  fetcher,
) {
  if (!key || key.length < 32) throw Error("HC_MEDIA_TOKEN szükséges.");
  const expected = Buffer.from("Bearer " + key);
  return http.createServer({ requestTimeout: 10000 }, async (req, res) => {
    const send = (status, value) => {
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(value));
    };
    const auth = Buffer.from(req.headers.authorization || "");
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected))
      return send(401, {});
    if (req.method !== "POST" || req.url !== "/media/catalog")
      return send(404, {});
    const size = Number(req.headers["content-length"]);
    if (!(size > 0 && size <= 4096)) return send(413, {});
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!input || typeof input !== "object" || Array.isArray(input))
        return send(400, {});
      const result = await catalog(input, { token, seerrKey }, fetcher);
      send(200, result);
    } catch {
      send(400, {});
    }
  });
}
module.exports = server;
if (require.main === module) server(process.env).listen(8789, "127.0.0.1");
