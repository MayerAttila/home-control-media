import test from "node:test";
import assert from "node:assert/strict";
import create from "./service.cjs";
const initial = {
  device: "dev",
  token: "private-first",
  id: "u1",
  name: "Első",
};
const movie = "a".repeat(32);
test("Link, switch and remove separate profiles without exposing credentials", async () => {
  let stored;
  const calls = [];
  const jf = create({
    initial,
    save: async (v) => {
      stored = v;
    },
    fetcher: async (url, opts) => {
      const path = new URL(url).pathname;
      calls.push([path, opts.headers.Authorization]);
      if (path === "/QuickConnect/Initiate")
        return Response.json({ Code: "test", Secret: "secret" });
      if (path === "/QuickConnect/Connect")
        return Response.json({ Authenticated: true });
      if (path === "/Users/AuthenticateWithQuickConnect")
        return Response.json({
          AccessToken: "private-second",
          User: { Id: "u2", Name: "Második" },
        });
      return Response.json({});
    },
  });
  assert.equal((await jf.request("profile")).name, "Első");
  assert.equal((await jf.request("login")).code, "test");
  assert.equal((await jf.request("profile")).active, "u1");
  const second = await jf.request("check");
  assert.equal(second.active, "u2");
  assert.equal(second.profiles.length, 2);
  assert.ok(!JSON.stringify(second).includes("private"));
  await jf.request("favorite", { id: movie, favorite: true });
  assert.match(calls.at(-1)[1], /private-second/);
  assert.ok((await jf.request("selectProfile", { id: "invalid" })).error);
  await jf.request("selectProfile", { id: "u1" });
  await jf.request("progress", { id: movie, position: 30, phase: "start" });
  assert.match(calls.at(-1)[1], /private-first/);
  assert.equal(
    (await create({ initial: stored }).request("profile")).name,
    "Első",
  );
  const after = await jf.request("logout");
  assert.deepEqual(after.profiles, [{ id: "u2", name: "Második" }]);
  assert.equal((await jf.request("overview")).offline, true);
});
test("A cancelled quick connection does not change the active account", async () => {
  const jf = create({
    initial,
    fetcher: async () => Response.json({ Code: "test", Secret: "secret" }),
  });
  await jf.request("login");
  await jf.request("cancelLogin");
  await jf.request("check");
  assert.equal((await jf.request("profile")).active, "u1");
});
test("Expired token drops only the affected session", async () => {
  const jf = create({
    initial: {
      active: "u1",
      profiles: [initial, { id: "u2", name: "Második" }],
    },
    save: async () => {},
    fetcher: async () => new Response(null, { status: 401 }),
  });
  assert.ok((await jf.request("browse")).error);
  assert.deepEqual((await jf.request("profile")).profiles, [
    { id: "u2", name: "Második" },
  ]);
});

test("Desktop and webOS use the configured server instead of the laptop", async () => {
  const base = "http://10.1.2.3:8096";
  const jf = create({
    base,
    publicUrl: base,
    fetcher: async (url) => {
      assert.equal(new URL(url).origin, base);
      return Response.json({
        ProductName: "Jellyfin Server",
        Secret: "test",
        Code: "ok",
      });
    },
  });
  for (const input of [{}, { ip: "10.1.2.9" }]) {
    assert.deepEqual(await jf.request("serverStatus", input), {
      online: true,
      url: base,
      host: "10.1.2.3",
    });
  }
  assert.deepEqual(await jf.request("login"), { code: "ok" });
});

test("Signed-in webOS is connected even without playback control", async () => {
  const tv = {
    Client: "Jellyfin for WebOS",
    IsActive: true,
    SupportsRemoteControl: false,
    UserId: "u1",
    RemoteEndPoint: "::ffff:10.0.0.7:53211",
  };
  const jf = create({
    initial,
    fetcher: async (url) => {
      assert.equal(
        new URL(url).searchParams.has("controllableByUserId"),
        false,
      );
      return Response.json([tv]);
    },
  });
  const status = (ip = "10.0.0.7") => jf.request("webosOnline", { ip });
  assert.deepEqual(await status(), { online: true });
  assert.deepEqual(await status("10.0.0.70"), { online: false });
  tv.IsActive = false;
  assert.deepEqual(await status(), { online: false });
  tv.IsActive = true;
  tv.UserId = "";
  assert.deepEqual(await status(), { online: false });
});
