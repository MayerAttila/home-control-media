const tmdb = require("./tmdb.cjs");
const seerr = require("./discover.cjs");

async function catalog(input, { token, seerrKey }, fetcher = fetch) {
  const configured = Boolean(token);
  if (!configured && input.upcoming) return { offline: true };
  if (!configured && !seerrKey) return { demo: true };
  const lookup = (args) =>
    configured ? tmdb(args, token, fetcher) : seerr(args, seerrKey, fetcher);
  try {
    const result = await lookup(input);
    if (input.feed === "soon" && result.cards && !input.query?.trim()) {
      try {
        const series = await lookup({ feed: "seriesSoon" });
        result.cards = result.cards
          .concat(series.cards)
          .sort((a, b) => a.year.localeCompare(b.year));
      } catch {
        result.warning = "A sorozatpremierek nem érhetők el.";
      }
    }
    return { ...result, configured };
  } catch (e) {
    // Network exceptions may contain a URL with credentials.
    const rejected =
      configured && e.message === "A TMDB elutasította a kulcsot.";
    return {
      configured,
      error: rejected ? e.message : "A katalógus lekérése sikertelen.",
    };
  }
}
module.exports = catalog;

// Local development transport. No listener or persisted credentials.
if (process.parentPort) {
  process.parentPort.on("message", async ({ data }) => {
    const { id, input, token, seerrKey } = data;
    const result = await catalog(input, { token, seerrKey });
    process.parentPort.postMessage({ id, result });
  });
}
