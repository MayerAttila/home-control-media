import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import store from "./personal.cjs";
import create from "./service.cjs";
const day = new Date().toLocaleDateString("sv-SE", {
  timeZone: "Europe/Budapest",
});
const card = { id: "movie:1", title: "Film" };
const wait = () => new Promise((resolve) => setImmediate(resolve));
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hc-profile-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return (catalog = async () => ({ premiere: day })) => store(dir, catalog);
}
test("Migration survives reload, respects seen events and cannot restore deleted titles", async (t) => {
  const open = fixture(t);
  const migrate = {
    op: "migrate",
    owner: "a",
    cards: [card],
    day,
    sent: [card.id],
    seen: [card.id],
    enabled: true,
  };
  const library = async () => [card.id];
  const first = open();
  first("a", migrate, library);
  await wait();
  const second = open();
  const snapshot = second("a", { op: "get", owner: "a" }, library);
  assert.equal(snapshot.events.length, 1);
  assert.deepEqual(snapshot.alerts, []);
  second("a", { op: "save", owner: "a", card, add: false }, library);
  assert.deepEqual(second("a", migrate, library).cards, []);
});
test("Shared account, isolated settings, background detection and read receipts", async (t) => {
  const open = fixture(t);
  const service = open();
  const call = (p, owner = "a", instance = service) =>
    instance(owner, { owner, ...p }, async () => [card.id]);
  call({ op: "settings", key: "enabled", value: false }, "b");
  assert.equal(call({ op: "get" }).enabled, true);
  call({ op: "save", card, add: true });
  await wait();
  call({ op: "get", background: true });
  const r = call({ op: "get" });
  assert.equal(r.fresh.length, 2);
  const other = open();
  assert.equal(call({ op: "get" }, "a", other).fresh.length, 0);
  assert.equal(call({ op: "get" }, "b").cards.length, 0);
  call({ op: "read", keys: r.fresh }, "a", other);
  assert.deepEqual(call({ op: "refresh" }).alerts, []);
  await wait();
  assert.deepEqual(call({ op: "get" }).alerts, []);
});
test("Former active profile cannot write through new session", async (t) => {
  const personal = fixture(t)();
  const api = create({
    personal,
    initial: { active: "a", profiles: [{ id: "a" }, { id: "b" }] },
    save: async () => {},
  });
  await api.request("selectProfile", { id: "b" });
  assert.ok(
    (await api.request("personal", { owner: "a", op: "save", card, add: true }))
      .error,
  );
  assert.deepEqual(
    (await api.request("personal", { owner: "b", op: "get" })).cards,
    [],
  );
});
test("Removing a title during a scan discards pending alerts", async (t) => {
  const service = fixture(t)();
  const call = (p) => service("a", { owner: "a", ...p }, async () => [card.id]);
  for (const add of [true, false]) call({ op: "save", card, add });
  await wait();
  const r = call({ op: "get" });
  assert.deepEqual(r.events, []);
  assert.deepEqual(r.alerts, []);
});

test("A missing TMDB entry does not hide other premieres", async (t) => {
  const service = fixture(t)(async (q) =>
    q.detail === card.id ? { error: "missing" } : { premiere: day },
  );
  const call = (p) => service("a", { owner: "a", ...p }, async () => []);
  call({
    op: "migrate",
    cards: [card, { id: "movie:2", title: "Second" }],
    seen: [],
    sent: [],
  });
  await wait();
  const r = call({ op: "get" });
  assert.ok(r.note);
  assert.deepEqual(
    r.events.map((e) => e.id),
    ["movie:2"],
  );
});

test("Appearance is validated, persistent and scoped to the current profile", (t) => {
  const open = fixture(t);
  const apply = (owner, p) => open()(owner, { owner, ...p }, async () => []);
  const choice = { op: "appearance", key: "accent", value: "sky" };
  apply("a", choice);
  apply("a", { ...choice, key: "avatar", value: "star" });
  const state = apply("a", { op: "get" });
  assert.equal(state.accent, "sky");
  assert.equal(state.avatar, "star");
  assert.equal(apply("b", { op: "get" }).accent, "teal");
  assert.throws(() => apply("a", { ...choice, value: "bad" }));
  assert.throws(() => apply("a", { ...choice, key: "enabled" }));
  assert.throws(() => apply("a", { ...choice, owner: "b" }));
});

test("Inbox remembers transitions across restarts without duplicating alerts", (t) => {
  const open = fixture(t);
  const call = (p, owner = "a") =>
    open()(owner, { owner, ...p }, async () => []);
  const report = (active) =>
    call({
      op: "observe",
      changes: [
        { kind: "downloads", id: "a".repeat(40), active, title: "Film" },
        { kind: "service", id: "Jellyfin", active },
        { kind: "storage", id: "Jetson", active },
      ],
    });
  assert.equal(report(true).inbox.length, 1);
  report(false);
  const result = report(true);
  assert.equal(result.inbox.length, 4);
  assert.equal(report(true).inbox.length, 4);
  assert.deepEqual(result.alerts, []);
  assert.equal(call({ op: "get" }, "b").inbox.length, 0);
  const keys = result.inbox.map((a) => a.key);
  assert.ok(call({ op: "read", keys }).inbox.every((a) => a.read));
  call({ op: "read", keys: [keys[0]], read: false });
  assert.equal(call({ op: "clearRead" }).inbox.length, 1);
  call({ op: "settings", key: "system", value: false });
  report(false);
  assert.equal(report(true).inbox.length, 2);
  assert.throws(() =>
    call({
      op: "observe",
      changes: [{ kind: "service", id: "unknown", active: true }],
    }),
  );
});
