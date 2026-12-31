const { randomUUID } = require("node:crypto");
const { isIPv4 } = require("node:net");
const valid = (id) => typeof id === "string" && /^[0-9a-f]{32}$/i.test(id);
function create({
  base = "http://127.0.0.1:8096",
  publicUrl,
  initial,
  save,
  uploads,
  personal,
  fetcher = fetch,
}) {
  let profiles = initial?.profiles || (initial?.token ? [initial] : []);
  let active = initial?.active ?? initial?.id;
  let pending;
  let queue = Promise.resolve();
  function serial(fn) {
    const next = queue.then(fn);
    queue = next.catch(() => {});
    return next;
  }
  function summary() {
    return {
      name: profiles.find((x) => x.id === active)?.name,
      active,
      profiles: profiles.map(({ id, name }) => ({ id, name })),
    };
  }
  async function commit(list, id) {
    await save({ profiles: list, active: id });
    profiles = list;
    active = id;
    return summary();
  }
  async function auth(action, p) {
    if (action === "profile") return summary();
    if (action === "cancelLogin") {
      pending = null;
      return {};
    }
    if (action === "selectProfile") {
      if (!profiles.some((x) => x.id === p.id))
        throw Error("Ismeretlen profil.");
      pending = null;
      return commit(profiles, p.id);
    }
    if (action === "logout") {
      pending = null;
      const old = profiles.find((x) => x.id === active);
      const left = profiles.filter((x) => x !== old);
      const result = await commit(left, null);
      if (old)
        await context(old)
          .api("/Sessions/Logout", {}, "POST")
          .catch(() => {});
      return result;
    }
    if (action === "login") {
      const device = "home-control-" + randomUUID();
      const { api } = context({ device });
      const result = await (
        await api("/QuickConnect/Initiate", {}, "POST")
      ).json();
      if (!result.Secret || !result.Code)
        throw Error("A Gyorskapcsolat nem érhető el.");
      pending = {
        expected: p.expected,
        secret: result.Secret,
        device,
        until: Date.now() + 180000,
      };
      return { code: result.Code };
    }
    if (!pending || pending.until < Date.now()) return {};
    const { secret, device, expected } = pending;
    if (expected !== p.expected) throw Error("Megváltozott a profil.");
    const { api } = context({ device });
    const result = await (
      await api("/QuickConnect/Connect", { secret })
    ).json();
    if (!result.Authenticated) return {};
    const r = await (
      await api("/Users/AuthenticateWithQuickConnect", {}, "POST", {
        Secret: secret,
      })
    ).json();
    if (!r.AccessToken || !r.User?.Id || !r.User.Name)
      throw Error("Sikertelen kapcsolódás.");
    pending = null;
    if (
      process.env.HC_IMPORT_OWNER &&
      r.User.Id !== (expected || process.env.HC_IMPORT_OWNER)
    ) {
      await context({ device, token: r.AccessToken })
        .api("/Sessions/Logout", {}, "POST")
        .catch(() => {});
      throw Error("A hozzárendelt Jellyfin-profilt válaszd.");
    }
    const next = {
      id: r.User.Id,
      name: r.User.Name,
      device,
      token: r.AccessToken,
    };
    return commit([...profiles.filter((x) => x.id !== next.id), next], next.id);
  }
  async function status(ip) {
    let target = base;
    if (ip && !publicUrl) {
      if (!isIPv4(ip)) throw Error("Hibás tévécím.");
      const socket = require("node:dgram").createSocket("udp4");
      try {
        await new Promise((resolve, reject) => {
          socket.once("error", reject);
          socket.connect(3001, ip, resolve);
        });
        target = "http://" + socket.address().address + ":8096";
      } finally {
        socket.close();
      }
    }
    const response = await fetcher(target + "/System/Info/Public", {
      redirect: "error",
      signal: AbortSignal.timeout(2500),
    });
    if (
      !response.ok ||
      (await response.json()).ProductName !== "Jellyfin Server"
    )
      throw Error("A Jellyfin nem érhető el.");
    const url = publicUrl || target;
    return { online: true, url, host: new URL(url).hostname };
  }
  async function request(action, p = {}) {
    try {
      if (
        [
          "profile",
          "selectProfile",
          "login",
          "check",
          "cancelLogin",
          "logout",
        ].includes(action)
      )
        return await serial(() => auth(action, p));
      if (action === "serverStatus") return await status(p.ip);
      const selected = profiles.find((x) => x.id === active);
      if (!selected) {
        if (action === "webosOnline") return { online: null };
        if (
          ["discoverIds", "overview", "nowPlaying", "seriesInventory"].includes(
            action,
          )
        )
          return { offline: true };
        throw Error("A médiatárhoz jelentkezz be.");
      }
      const result =
        action === "personal"
          ? personal(selected.id, p, inventory(selected))
          : await context(selected).request(action, p);
      if (active !== selected.id) return { error: "A profil megváltozott." };
      return result;
    } catch (e) {
      return {
        error:
          e instanceof SyntaxError || e.code || e.message === "fetch failed"
            ? "A Jellyfin nem érhető el."
            : e.message,
      };
    }
  }
  function inventory(profile) {
    return async () => {
      const result = await context(profile).request("discoverIds", {});
      if (!result.ids) throw Error("Jellyfin offline");
      return result.ids;
    };
  }
  return {
    request,
    tick() {
      for (const profile of profiles)
        personal(
          profile.id,
          { owner: profile.id, op: "get", background: true },
          inventory(profile),
        );
    },
    stream: (req) => context(profiles.find((x) => x.id === active)).stream(req),
  };
  function context(session) {
    const device = session?.device;
    async function api(
      route,
      query = {},
      method = "GET",
      body,
      auth = session,
    ) {
      const headers = {
        Authorization:
          'MediaBrowser Client="Home Control", Device="Desktop", DeviceId="' +
          (auth?.device || device) +
          '", Version="1.0"' +
          (auth?.token ? ', Token="' + auth.token + '"' : ""),
      };
      if (body) headers["Content-Type"] = "application/json";
      const r = await fetcher(base + route + "?" + new URLSearchParams(query), {
        headers,
        method,
        body: body ? JSON.stringify(body) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(
          route.includes("/Subtitles/") ? 60000 : 12000,
        ),
      });
      if (!r.ok) {
        if (r.status === 401 && auth?.token && session === auth) {
          if (profiles.includes(auth))
            await serial(async () => {
              if (profiles.includes(auth))
                await commit(
                  profiles.filter((x) => x !== auth),
                  active === auth.id ? null : active,
                );
            });
        }
        throw Error(
          r.status === 401
            ? "Jelentkezz be újra a Jellyfinbe."
            : "Jellyfin hiba (" + r.status + ").",
        );
      }
      return r;
    }
    function item(i) {
      const trailer = i.RemoteTrailers?.map((t) => t.Url).find((u) =>
        /^https:\/\/(www\.)?(youtube\.com\/watch\?|youtu\.be\/)/i.test(u),
      );
      return {
        id: i.Id,
        season: i.ParentIndexNumber,
        episode: i.IndexNumber,
        seriesId: i.SeriesId,
        title:
          i.Type === "Episode" && i.IndexNumber != null
            ? "S" +
              String(i.ParentIndexNumber ?? 0).padStart(2, "0") +
              "E" +
              String(i.IndexNumber).padStart(2, "0") +
              " · " +
              i.Name
            : i.Name,
        type: i.Type,
        series: i.SeriesName,
        year: i.ProductionYear,
        genres: i.Genres || [],
        overview: i.Overview,
        rating: i.CommunityRating,
        minutes: Math.round((i.RunTimeTicks || 0) / 6e8),
        favorite: !!i.UserData?.IsFavorite,
        position: i.UserData?.PlaybackPositionTicks || 0,
        progress: i.UserData?.PlayedPercentage || 0,
        poster: i.ImageTags?.Primary ? i.Id : i.SeriesId || null,
        trailer,
      };
    }
    async function browse(action, p) {
      if (!session) throw Error("A médiatárhoz jelentkezz be.");
      const userId = session.id;
      if (action === "browse") {
        const fields = "Genres,Overview,RemoteTrailers";
        const all = [];
        let index = 0;
        do {
          const r = await (
            await api("/Items", {
              userId,
              recursive: true,
              includeItemTypes: "Movie,Series",
              sortBy: "DateCreated",
              sortOrder: "Descending",
              fields,
              startIndex: index,
              limit: 250,
              enableUserData: true,
            })
          ).json();
          all.push(...r.Items.map(item));
          index += r.Items.length;
          if (!r.Items.length || index >= r.TotalRecordCount) break;
        } while (true);
        const resume = await (
          await api("/UserItems/Resume", {
            userId,
            limit: 20,
            mediaTypes: "Video",
            fields,
          })
        ).json();
        return { items: all, resume: resume.Items.map(item) };
      }
      if (!valid(p.id)) throw Error("Érvénytelen azonosító.");
      if (action === "subtitle") {
        if (!valid(p.source) || !Number.isInteger(p.index) || p.index < 0)
          throw Error("Hibás felirat.");
        const text = await (
          await api(
            "/Videos/" +
              p.id +
              "/" +
              p.source +
              "/Subtitles/" +
              p.index +
              "/Stream.vtt",
          )
        ).text();
        if (!text.trimStart().startsWith("WEBVTT"))
          throw Error("A felirat nem olvasható.");
        return { vtt: text };
      }
      if (action === "playItem") {
        const i = await (
          await api("/Items/" + p.id, {
            userId,
            fields: "MediaStreams,MediaSources",
          })
        ).json();
        if (!["Movie", "Episode", "Video"].includes(i.Type))
          throw Error("Válassz filmet vagy epizódot.");
        const src = i.MediaSources?.[0];
        const tracks = (src?.MediaStreams || i.MediaStreams || [])
          .filter((t) => ["Audio", "Subtitle"].includes(t.Type))
          .map((t) => ({
            index: t.Index,
            type: t.Type,
            label: t.DisplayTitle || t.Language || String(t.Index),
            codec: t.Codec,
            text: !!t.IsTextSubtitleStream,
            default: !!t.IsDefault,
          }));
        return { film: { ...item(i), tracks, source: src?.Id || i.Id } };
      }
      if (action === "cast") return require("./cast.cjs")(api, userId, p);
      if (action === "poster") {
        const r = await api("/Items/" + p.id + "/Images/Primary", {
          maxWidth: 360,
          quality: 84,
          format: "Jpg",
        });
        return {
          image:
            "data:image/jpeg;base64," +
            Buffer.from(await r.arrayBuffer()).toString("base64"),
        };
      }
      if (action === "favorite") {
        await api(
          "/UserFavoriteItems/" + p.id,
          { userId },
          p.favorite ? "POST" : "DELETE",
        );
        return {};
      }
      if (action === "episodes") {
        const r = await (
          await api("/Shows/" + p.id + "/Episodes", {
            userId,
            fields: "Overview,Genres,RemoteTrailers",
          })
        ).json();
        return { items: r.Items.map(item) };
      }
      if (action === "progress") {
        if (
          !["start", "progress", "stop"].includes(p.phase) ||
          !Number.isSafeInteger(p.position) ||
          p.position < 0
        )
          throw Error("Hibás időpont.");
        await api(
          "/Sessions/Playing" +
            { start: "", progress: "/Progress", stop: "/Stopped" }[p.phase],
          {},
          "POST",
          {
            ItemId: p.id,
            PositionTicks: p.position,
            IsPaused: !!p.paused,
            CanSeek: true,
            PlayMethod: p.remux ? "Transcode" : "DirectPlay",
          },
        );
        return {};
      }
      throw Error("Ismeretlen művelet.");
    }
    async function stream(request) {
      const id = new URL(request.url).pathname.slice(1);
      if (new URL(request.url).hostname !== "library" || !session || !valid(id))
        return new Response(null, { status: 403 });
      const opts = new URL(request.url).searchParams;
      const audio = opts.get("audio"),
        source = opts.get("source"),
        ticks = opts.get("ticks");
      const remux =
        audio != null &&
        /^\d+$/.test(audio) &&
        valid(source) &&
        /^\d+$/.test(ticks);
      const route = remux
        ? "/stream.mp4?" +
          new URLSearchParams({
            mediaSourceId: source,
            audioStreamIndex: audio,
            startTimeTicks: ticks,
            audioCodec: "aac",
            videoCodec: "h264",
            allowVideoStreamCopy: "true",
            enableAutoStreamCopy: "true",
            maxAudioChannels: "2",
            deviceId: device,
          })
        : "/stream?static=true";
      const range = !remux && request.headers.get("range");
      const r = await fetcher(base + "/Videos/" + id + route, {
        headers: { "X-Emby-Token": session.token, ...(range ? { range } : {}) },
        signal: request.signal,
        redirect: "error",
      });
      const headers = new Headers();
      for (const key of [
        "content-type",
        "content-length",
        "content-range",
        "accept-ranges",
      ])
        if (r.headers.has(key)) headers.set(key, r.headers.get(key));
      return new Response(r.body, { status: r.status, headers });
    }
    async function request(action, p) {
      if (action === "webSession") {
        const device = "hc-web-" + randomUUID();
        const guest = context({ device });
        const start = await (
          await guest.api("/QuickConnect/Initiate", {}, "POST")
        ).json();
        if (!start.Code || !start.Secret)
          throw Error("Gyorskapcsolat szükséges.");
        await api("/QuickConnect/Authorize", { code: start.Code }, "POST");
        const result = await (
          await guest.api("/Users/AuthenticateWithQuickConnect", {}, "POST", {
            Secret: start.Secret,
          })
        ).json();
        if (
          result.User?.Id !== session.id ||
          !result.AccessToken ||
          !result.ServerId
        )
          throw Error("A profil nem egyezik.");
        return {
          device,
          server: result.ServerId,
          profile: session.id,
          access: result.AccessToken,
        };
      }
      if (
        ["profiles", "createProfile"].includes(action) &&
        session.id === process.env.HC_IMPORT_OWNER
      ) {
        if (action === "profiles") {
          const users = await (await api("/Users")).json();
          return {
            profiles: users
              .filter((u) => !u.Policy?.IsDisabled)
              .map((u) => ({
                name: u.Name,
                id: u.Id,
                admin: !!u.Policy?.IsAdministrator,
              })),
          };
        }
        if (
          typeof p.name !== "string" ||
          !p.name.trim() ||
          typeof p.password !== "string" ||
          p.password.length < 8
        )
          throw Error(
            "Adj meg nevet és külön, legalább 8 karakteres Jellyfin-jelszót.",
          );
        const u = await (
          await api("/Users/New", {}, "POST", {
            Name: p.name.trim(),
            Password: p.password,
          })
        ).json();
        try {
          const user = await (await api("/Users/" + u.Id)).json();
          if (!user.Policy || user.Policy.IsAdministrator) throw Error();
          if (user.Policy.IsHidden !== !p.visible)
            await api("/Users/" + u.Id + "/Policy", {}, "POST", {
              ...user.Policy,
              IsHidden: !p.visible,
            });
        } catch {
          return {
            id: u.Id,
            name: u.Name,
            error:
              "A profil létrejött, a láthatóságot ellenőrizd a Jellyfinben.",
          };
        }
        return { id: u.Id, name: u.Name };
      }
      if (action === "importAccess") {
        const user = await (await api("/Users/Me")).json();
        return {
          allowed:
            user.Id === session.id && user.Policy?.IsAdministrator === true,
          owner: session.id,
        };
      }
      if (action === "storage")
        return require("./storage.cjs")(api, session.id);
      if (action === "webosOnline") return { online: await webosOnline(p.ip) };
      if (action === "libraryUpload" && uploads)
        return uploads(
          session.id,
          p,
          async () => {
            const user = await (await api("/Users/Me")).json();
            if (!user.Policy?.IsAdministrator)
              throw Error(
                "Az importáláshoz Jellyfin-adminisztrátor szükséges.",
              );
          },
          () => api("/Library/Refresh", {}, "POST"),
        );
      if (action === "refresh") {
        await api("/Library/Refresh", {}, "POST");
        return { ok: true };
      }
      if (action === "overview" || action === "nowPlaying") {
        if (!session) return { offline: true };
        const userId = session.id;
        if (action === "nowPlaying")
          return require("./cast.cjs")(api, userId, {
            ip: p.ip,
            command: "status",
          });
        const fields = "Genres,Overview,RemoteTrailers";
        const [items, resume] = await Promise.all([
          api("/Items", {
            userId,
            recursive: true,
            includeItemTypes: "Movie,Episode",
            sortBy: "DateCreated",
            sortOrder: "Descending",
            fields,
            enableUserData: true,
            limit: 10,
          }).then((r) => r.json()),
          api("/UserItems/Resume", {
            userId,
            mediaTypes: "Video",
            limit: 8,
            fields,
          }).then((r) => r.json()),
        ]);
        return { items: items.Items.map(item), resume: resume.Items.map(item) };
      }
      if (action === "seriesInventory") {
        if (!session || !valid(p.id)) return {};
        const r = await (
          await api("/Shows/" + p.id + "/Episodes", {
            userId: session.id,
            isMissing: false,
            enableImages: false,
            fields: "MediaSources",
          })
        ).json();
        const available = [],
          episodeIds = {};
        for (const i of r.Items) {
          if (
            i.LocationType === "Virtual" ||
            i.IsMissing ||
            !Number.isInteger(i.IndexNumber)
          )
            continue;
          for (
            let n = i.IndexNumber;
            n <=
            Math.min(i.IndexNumber + 200, i.IndexNumberEnd ?? i.IndexNumber);
            n++
          ) {
            const key = i.ParentIndexNumber + ":" + n;
            available.push(key);
            episodeIds[key] = i.Id;
          }
        }
        return { available, episodeIds };
      }
      if (action === "discoverIds") {
        if (!session) return {};
        const ids = [],
          links = {};
        let startIndex = 0;
        while (true) {
          const r = await (
            await api("/Items", {
              userId: session.id,
              recursive: true,
              includeItemTypes: "Movie,Series",
              fields: "ProviderIds",
              enableImages: false,
              enableUserData: false,
              startIndex,
              limit: 500,
            })
          ).json();
          for (const i of r.Items)
            if (i.ProviderIds?.Tmdb) {
              const id =
                (i.Type === "Movie" ? "movie:" : "tv:") + i.ProviderIds.Tmdb;
              ids.push(id);
              links[id] = i.Id;
            }
          startIndex += r.Items.length;
          if (!r.Items.length || startIndex >= r.TotalRecordCount) break;
        }
        return { ids, links };
      }
      return browse(action, p);
    }
    async function webosOnline(ip) {
      if (!session) return null;
      // A signed-in TV can browse even when it cannot receive playback commands.
      const sessions = await (await api("/Sessions")).json();
      return sessions.some(
        (s) =>
          s.Client === "Jellyfin for WebOS" &&
          s.IsActive === true &&
          !!s.UserId &&
          s.RemoteEndPoint?.replace(/^::ffff:/, "").split(":")[0] === ip,
      );
    }
    return { api, request, stream };
  }
}
module.exports = create;
