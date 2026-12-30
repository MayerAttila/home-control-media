const routes = {
  trending: "trending/all/day",
  movie: "movie/popular",
  tv: "tv/popular",
  soon: "movie/upcoming",
  seriesSoon: "discover/tv",
};
async function tmdb(
  {
    feed = "trending",
    query = "",
    trailer,
    detail,
    season,
    filters,
    options,
    upcoming,
  },
  token,
  fetcher = fetch,
) {
  if (!Object.hasOwn(routes, feed)) throw Error("Hibás lista.");
  let route = routes[feed];
  const params = new URLSearchParams({ language: "hu-HU" });
  if (detail) {
    if (!/^(movie|tv):[1-9]\d{0,9}$/.test(detail))
      throw Error("Hibás azonosító.");
    route = detail.replace(":", "/");
    if (upcoming) {
      if (detail.startsWith("movie:"))
        params.set("append_to_response", "release_dates");
    } else if (season != null) {
      if (
        !detail.startsWith("tv:") ||
        !Number.isInteger(season) ||
        season < 0 ||
        season > 9999
      )
        throw Error("Hibás évad.");
      route += "/season/" + season;
    } else params.set("append_to_response", "credits,similar");
  } else if (options) {
    if (
      !["movie", "tv"].includes(feed) ||
      !["genre", "provider"].includes(options)
    )
      throw Error("Hibás szűrő.");
    route =
      options === "genre"
        ? "genre/" + feed + "/list"
        : "watch/providers/" + feed;
    params.set("watch_region", "HU");
  } else if (filters && ["movie", "tv"].includes(feed) && !query.trim()) {
    route = "discover/" + feed;
    const rules = {
      year: feed === "movie" ? "primary_release_year" : "first_air_date_year",
      rating: "vote_average.gte",
      genre: "with_genres",
      provider: "with_watch_providers",
    };
    for (const [k, v] of Object.entries(filters)) {
      if (!v) continue;
      if (!Object.hasOwn(rules, k) || !/^\d{1,6}$/.test(v))
        throw Error("Hibás szűrő.");
      params.set(rules[k], v);
    }
    if (filters.provider) {
      params.set("watch_region", "HU");
      params.set("with_watch_monetization_types", "flatrate");
    }
    if (filters.rating) params.set("vote_count.gte", "25");
  } else if (trailer) {
    if (!/^(movie|tv):[1-9]\d{0,9}$/.test(trailer))
      throw Error("Hibás azonosító.");
    route = trailer.replace(":", "/") + "/videos";
    params.set("include_video_language", "hu,en");
  } else if (query.trim()) {
    route = "search/" + (["tv", "movie"].includes(feed) ? feed : "multi");
    params.set("query", query.trim().slice(0, 120));
    params.set("include_adult", "false");
  } else if (feed === "seriesSoon") {
    const now = Date.now();
    params.set("first_air_date.gte", new Date(now).toISOString().slice(0, 10));
    params.set(
      "first_air_date.lte",
      new Date(now + 90 * 86400000).toISOString().slice(0, 10),
    );
  } else if (feed === "soon") params.set("region", "HU");
  const headers = { Accept: "application/json" };
  if (/^[a-f0-9]{32}$/i.test(token)) params.set("api_key", token);
  else headers.Authorization = "Bearer " + token;
  const res = await fetcher(
    "https://api.themoviedb.org/3/" + route + "?" + params,
    { headers, redirect: "error", signal: AbortSignal.timeout(10000) },
  ).catch(() => {
    throw Error("A TMDB nem érhető el.");
  });
  if (!res.ok)
    throw Error(
      res.status === 401
        ? "A TMDB elutasította a kulcsot."
        : "TMDB hiba (" + res.status + ").",
    );
  const data = await res.json();
  if (upcoming && detail) {
    if (detail.startsWith("movie:")) {
      const hu =
        data.release_dates?.results?.find((x) => x.iso_3166_1 === "HU")
          ?.release_dates || [];
      const local = hu
        .filter((x) => [2, 3].includes(x.type) && x.release_date)
        .map((x) => x.release_date.slice(0, 10))
        .sort()[0];
      return { premiere: local || data.release_date || null, local: !!local };
    }
    const episode = (e) =>
      e?.air_date
        ? {
            date: e.air_date,
            season: e.season_number,
            episode: e.episode_number,
            title: e.name,
          }
        : null;
    return {
      next: episode(data.next_episode_to_air),
      last: episode(data.last_episode_to_air),
      seasons: (data.seasons || []).map((s) => ({
        n: s.season_number,
        date: s.air_date,
      })),
    };
  }
  if (options)
    return {
      filterOptions:
        options === "genre"
          ? data.genres
          : data.results.map((x) => ({
              id: x.provider_id,
              name: x.provider_name,
            })),
    };
  if (detail && season != null)
    return {
      episodes: data.episodes.map((e) => ({
        n: e.episode_number,
        title: e.name,
        date: e.air_date,
        summary: e.overview,
        minutes: e.runtime,
        still: e.still_path,
      })),
    };
  const results = detail ? data.similar?.results || [] : data.results;
  if (!Array.isArray(results)) throw Error("Hibás TMDB-válasz.");
  if (trailer) {
    const clips = results.filter(
      (v) =>
        v.site === "YouTube" &&
        v.type === "Trailer" &&
        /^[\w-]{11}$/.test(v.key),
    );
    return {
      video: (clips.find((v) => v.iso_639_1 === "hu") || clips[0])?.key,
    };
  }
  const cards = [];
  for (const x of results) {
    const kind = x.media_type ?? (x.title ? "movie" : "tv");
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
      year: (x.release_date || x.first_air_date || "").slice(0, 4),
      summary: x.overview || "",
      score: x.vote_average?.toFixed(1),
      poster: x.poster_path,
      landscape: x.backdrop_path,
    });
  }
  if (detail)
    return {
      info: {
        title: data.title || data.name,
        originalTitle: data.original_title || data.original_name,
        summary: data.overview,
        landscape: data.backdrop_path,
        poster: data.poster_path,
        genres: data.genres.map((g) => g.name),
        minutes: data.runtime || data.episode_run_time?.[0],
        date: data.release_date || data.first_air_date,
        cast: (data.credits?.cast || []).slice(0, 12).map((x) => ({
          name: x.name,
          role: x.character,
          photo: x.profile_path,
        })),
        seasons: (data.seasons || []).map((s) => ({
          n: s.season_number,
          title: s.name,
          count: s.episode_count,
        })),
        similar: cards.slice(0, 10),
      },
    };
  return { cards, source: "TMDB" };
}
module.exports = tmdb;
