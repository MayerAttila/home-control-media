module.exports = async function discover(
  { feed = "trending", query = "", trailer },
  key = process.env.SEERR_API_KEY,
  fetcher = fetch,
) {
  if (!key) return { demo: true };
  const routes = {
    trending: "discover/trending",
    movie: "discover/movies",
    tv: "discover/tv",
    soon: "discover/movies/upcoming",
    seriesSoon: "discover/tv/upcoming",
  };
  const params = new URLSearchParams({ language: "hu-HU" });
  let path = routes[feed];
  if (trailer) {
    if (!/^(movie|tv):[1-9]\d{0,9}$/.test(trailer))
      throw Error("Hibás azonosító.");
    path = trailer.replace(":", "/");
  } else if (query.trim()) {
    path = "search";
    params.set("query", query.trim().slice(0, 120));
  } else if (!Object.hasOwn(routes, feed)) throw Error("Hibás lista.");
  const res = await fetcher(
    "http://127.0.0.1:5055/api/v1/" + path + "?" + params,
    {
      redirect: "error",
      headers: { "X-Api-Key": key },
      signal: AbortSignal.timeout(9000),
    },
  );
  if (!res.ok) throw Error("Seerr hiba (" + res.status + ").");
  const data = await res.json();
  if (trailer) {
    const v = data.relatedVideos?.find(
      (x) =>
        x.site === "YouTube" &&
        x.type === "Trailer" &&
        /^[\w-]{11}$/.test(x.key),
    );
    return { video: v?.key };
  }
  const cards = [];
  for (const x of data.results) {
    const kind = x.mediaType ?? (x.title ? "movie" : "tv");
    if (
      !["tv", "movie"].includes(kind) ||
      !Number.isSafeInteger(x.id) ||
      !(x.title || x.name) ||
      x.adult
    )
      continue;
    cards.push({
      id: kind + ":" + x.id,
      title: x.title || x.name,
      year: (x.releaseDate || x.firstAirDate || "").slice(0, 4),
      summary: x.overview || "",
      score: x.voteAverage?.toFixed(1),
      poster: x.posterPath,
      landscape: x.backdropPath,
    });
  }
  return { cards };
};
