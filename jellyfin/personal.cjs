const fs = require("node:fs"),
  path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
function card(c) {
  if (
    !/^(movie|tv):[1-9]\d{0,9}$/.test(c?.id) ||
    typeof c.title !== "string" ||
    !c.title.trim()
  )
    throw Error("Hibás cím.");
  const out = { id: c.id, year: "", summary: "" };
  for (const k of ["title", "summary", "year", "poster", "landscape", "score"])
    if (typeof c[k] === "string")
      out[k] = c[k].slice(0, k === "summary" ? 5000 : 500);
  if (Number.isInteger(c.art)) out.art = c.art;
  return out;
}
async function releases(cards, months, catalog, previous) {
  let partial = false;
  const events = new Map();
  for (const { id } of cards) {
    try {
      const d = await catalog({ detail: id, upcoming: true });
      if (d.error || d.offline) throw Error();
      if (d.premiere)
        events.set(id, { key: id, id, date: d.premiere, local: d.local });
      if (!id.startsWith("tv:")) continue;
      function add(air) {
        if (!air?.date) return;
        const key = id + ":" + air.season + ":" + air.episode;
        events.set(key, { key, id, date: air.date, air });
      }
      add(d.last);
      add(d.next);
      const seasons = (d.seasons || [])
        .filter((s) => s.n > 0 && s.date)
        .sort((a, b) => a.date.localeCompare(b.date));
      const wanted = new Set();
      for (const m of months) {
        for (const [i, s] of seasons.entries()) {
          const end = seasons[i + 1]?.date.slice(0, 7);
          if (s.date.slice(0, 7) <= m && (!end || end >= m)) wanted.add(s.n);
        }
        for (const a of [d.last, d.next])
          if (a?.date.startsWith(m)) wanted.add(a.season);
      }
      for (const season of wanted) {
        const r = await catalog({ detail: id, season });
        if (r.error || r.offline) throw Error();
        for (const e of r.episodes || [])
          if (months.includes(e.date?.slice(0, 7)))
            add({ season, episode: e.n, title: e.title, date: e.date });
      }
    } catch {
      partial = true;
      for (const e of previous)
        if (e.id === id && !events.has(e.key)) events.set(e.key, e);
    }
  }
  return {
    partial,
    rows: [...events.values()].sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        (a.air?.episode || 0) - (b.air?.episode || 0),
    ),
  };
}
module.exports = function personal(dir, catalog) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const busy = new Set(),
    retry = new Map();
  function request(owner, p, library) {
    if (!owner || owner !== p.owner) throw Error("A profil megváltozott.");
    const file = path.join(
      dir,
      createHash("sha256").update(owner).digest("hex") + ".json",
    );
    const today = new Date().toLocaleDateString("sv-SE", {
        timeZone: "Europe/Budapest",
      }),
      current = today.slice(0, 7),
      month = p.month || current;
    if (!/^\d{4}-(0[1-9]|1[012])$/.test(month)) throw Error("Hibás hónap.");
    const read = () =>
      fs.existsSync(file)
        ? JSON.parse(fs.readFileSync(file, "utf8"))
        : {
            cards: [],
            enabled: true,
            available: true,
            seen: [],
            sent: [],
            alerts: [],
            cache: {},
            rev: 0,
          };
    const write = (s) => {
      fs.writeFileSync(file + ".tmp", JSON.stringify(s), { mode: 0o600 });
      fs.renameSync(file + ".tmp", file);
    };
    const s = read();
    let dirty = true;
    switch (p.op) {
      case "get":
        dirty = !p.background && !fs.existsSync(file);
        break;
      case "migrate":
        if (s.migrated) {
          dirty = false;
          break;
        }
        const old = p.cards.map(card);
        s.cards = [
          ...new Map([...old, ...s.cards].map((c) => [c.id, c])).values(),
        ];
        if (!s.configured) s.enabled = p.enabled !== false;
        s.seen = [
          ...new Set([
            ...s.seen,
            ...p.seen.filter((x) => typeof x === "string"),
          ]),
        ];
        s.sent = [
          ...new Set([
            ...s.sent,
            ...p.sent
              .filter((x) => typeof x === "string")
              .map((k) => p.day + "/" + k),
          ]),
        ];
        s.migrated = true;
        s.rev++;
        break;
      case "save": {
        const c = card(p.card);
        s.cards = s.cards.filter((x) => x.id !== c.id);
        if (p.add === true) s.cards.unshift(c);
        else if (p.add === false) {
          s.seen = s.seen.filter((x) => x !== c.id);
          s.alerts = s.alerts.filter((x) => x.id !== c.id);
        } else throw Error("Hibás művelet.");
        s.rev++;
        break;
      }
      case "appearance": {
        const choices = {
          accent: ["teal", "sky", "violet", "amber", "rose"],
          avatar: ["letter", "star", "moon", "film", "music"],
        };
        if (
          !Object.hasOwn(choices, p.key) ||
          typeof p.key !== "string" ||
          !choices[p.key].includes(p.value)
        )
          throw Error("Hibás megjelenési beállítás.");
        s[p.key] = p.value;
        break;
      }
      case "settings":
        if (
          !["available", "enabled", "downloads", "system"].includes(p.key) ||
          typeof p.value !== "boolean"
        )
          throw Error("Hibás beállítás.");
        s[p.key] = p.value;
        s.configured = true;
        if (!p.value)
          for (const a of s.alerts) {
            if (
              a.kind === p.key ||
              (p.key === "system" && ["storage", "service"].includes(a.kind))
            )
              a.read = true;
          }
        break;
      case "read":
        if (!Array.isArray(p.keys) || p.keys.length > 100)
          throw Error("Hibás értesítéslista.");
        for (const a of s.alerts)
          if (p.keys.includes(a.key)) a.read = p.read !== false;
        break;
      case "observe": {
        const previous = s.observed || {};
        const next = { ...previous };
        if (!Array.isArray(p.changes) || p.changes.length > 200)
          throw Error("Hibás állapotlista.");
        for (const c of p.changes) {
          const { kind, id, active } = c;
          if (
            typeof active !== "boolean" ||
            typeof id !== "string" ||
            !(
              (kind === "downloads" &&
                /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(id) &&
                typeof c.title === "string" &&
                c.title.length <= 200) ||
              (kind === "service" &&
                ["Jellyfin", "qBittorrent", "Seerr", "Monitor"].includes(id)) ||
              (kind === "storage" && ["Jetson", "Médiatár"].includes(id))
            )
          )
            throw Error("Hibás értesítési adat.");
          const key = kind + ":" + id;
          if (
            active &&
            previous[key] !== true &&
            (kind === "storage" || previous[key] === false) &&
            s[kind === "downloads" ? "downloads" : "system"] !== false
          ) {
            s.alerts.unshift({
              key: randomUUID(),
              kind,
              title: kind === "downloads" ? c.title : id,
              day: today,
              at: Date.now(),
              delivered: true,
            });
            s.alerts = s.alerts.slice(0, 100);
          }
          delete next[key];
          next[key] = active;
        }
        const entries = Object.entries(next);
        s.observed = Object.fromEntries([
          ...entries.filter(([k]) => !k.startsWith("downloads:")),
          ...entries.filter(([k]) => k.startsWith("downloads:")).slice(-500),
        ]);
        dirty = JSON.stringify(previous) !== JSON.stringify(s.observed);
        break;
      }
      case "clearRead":
        s.alerts = s.alerts.filter((a) => !a.read);
        break;
      case "refresh":
        s.rev++;
        break;
      default:
        throw Error("Hibás művelet.");
    }
    if (dirty) {
      write(s);
      retry.delete(owner);
    }
    const cache = s.cache[month];
    const calendar =
      s.cards.length &&
      (!cache ||
        cache.rev !== s.rev ||
        cache.day !== today ||
        Date.now() - cache.time > 3600000);
    const check =
      s.cards.length &&
      (s.checkedRev !== s.rev || Date.now() - (s.checked || 0) > 300000);
    function alert(state, kind, c, suffix = "") {
      if (state[kind])
        state.alerts = [
          {
            key: randomUUID(),
            id: c.id,
            kind,
            title: c.title + suffix,
            day: today,
            at: Date.now(),
          },
          ...state.alerts,
        ].slice(0, 100);
    }
    if (
      (check || calendar) &&
      !busy.has(owner) &&
      !(retry.get(owner) > Date.now())
    ) {
      busy.add(owner);
      // Re-read after each network operation so concurrent edits always win.
      async function run() {
        const jobs = [];
        if (check)
          jobs.push(
            (async () => {
              const ids = new Set(await library());
              const state = read();
              if (state.rev !== s.rev) return;
              const matches = state.cards.filter((c) => ids.has(c.id));
              for (const c of matches)
                if (!state.seen.includes(c.id)) alert(state, "available", c);
              state.seen = matches.map((c) => c.id);
              state.checkedRev = s.rev;
              state.checked = Date.now();
              write(state);
            })(),
          );
        if (calendar)
          jobs.push(
            (async () => {
              const { rows, partial } = await releases(
                s.cards,
                [...new Set([current, month])],
                catalog,
                cache?.rows || [],
              );
              const state = read();
              if (state.rev !== s.rev) return;
              state.sent = state.sent.filter((x) => x.startsWith(today + "/"));
              for (const e of rows)
                if (
                  e.date === today &&
                  !state.sent.includes(today + "/" + e.key)
                ) {
                  state.sent.push(today + "/" + e.key);
                  alert(
                    state,
                    "enabled",
                    state.cards.find((c) => c.id === e.id),
                    e.air ? " · S" + e.air.season + " E" + e.air.episode : "",
                  );
                }
              delete state.cache[month];
              state.cache[month] = {
                rows,
                rev: partial ? -1 : s.rev,
                day: today,
                time: Date.now(),
              };
              while (Object.keys(state.cache).length > 6)
                delete state.cache[Object.keys(state.cache)[0]];
              write(state);
              if (partial) throw Error("Partial catalog");
            })(),
          );
        if (
          (await Promise.allSettled(jobs)).some((r) => r.status === "rejected")
        )
          retry.set(owner, Date.now() + 60000);
        else retry.delete(owner);
        busy.delete(owner);
      }
      void run();
    }
    if (p.background) return;
    const fresh = s.alerts
      .filter((a) => !a.read && !a.delivered)
      .map((a) => a.key);
    if (fresh.length) {
      for (const a of s.alerts) a.delivered = true;
      write(s);
    }
    const cards = new Map(s.cards.map((c) => [c.id, c]));
    return {
      owner,
      today,
      cards: s.cards,
      accent: s.accent || "teal",
      avatar: s.avatar || "letter",
      enabled: s.enabled,
      available: s.available,
      migrated: s.migrated,
      downloads: s.downloads !== false,
      system: s.system !== false,
      inbox: s.alerts,
      alerts: s.alerts.filter(
        (a) => !a.read && ["enabled", "available"].includes(a.kind),
      ),
      fresh,
      events: (cache?.rows || [])
        .filter((e) => cards.has(e.id))
        .map((e) => ({ ...e, card: cards.get(e.id) })),
      loading: busy.has(owner),
      note: retry.has(owner)
        ? "A TMDB vagy a Jellyfin frissítése nem sikerült. Újrapróbáljuk."
        : "",
    };
  }
  return request;
};
