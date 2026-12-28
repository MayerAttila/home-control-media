# Jellyfin

A modul Node.js 22+ alatt fut npm függőségek nélkül. A PC-n az Electron külön folyamatot indít, és titkosított fájlban tárolja a profilokat. A Jetsonon a `node jellyfin/http.cjs` parancs a HC_MEDIA_TOKEN változót igényli, a munkakönyvtár profiles almappája privát állapot. A [systemd telepítés](https://github.com/MayerAttila/home-control/tree/main/infrastructure/jetson-media) kezeli a könyvtárat és a hozzáféréseket.

A kliens a központi API-n át hívja a POST /api/v1/media/jellyfin végpontot, például `{"action":"profile","input":{}}`. Küldd a Bearer kulcsot és az adott kliens saját X-HC-Client azonosítóját. A munkamenetekhez kapcsolódó titkokat ne naplózd.

- A login egyszer használatos kódot ad. A felhasználó a kívánt Jellyfin-fiókban hagyja jóvá. A check eredménye megadja az aktív profilt, a cancelLogin megszakítja a várakozást.
- A profile csak az azonosítókat és a neveket adja vissza. A selectProfile bemenete az id. A logout leválasztja az aktív fiókot az adott kliensről.
- A browse, overview, discoverIds, seriesInventory, episodes, poster, favorite és refresh kezeli a médiatárat. A playItem, subtitle, progress, cast, nowPlaying, webosOnline és serverStatus a lejátszást és az állapotot szolgálja ki.
- A GET /api/v1/media/video/{item} támogatja a részleges olvasást. A tévén a megfelelő Jellyfin-profilnak is be kell jelentkeznie.

Önálló próbák a Media repóban a `node --test jellyfin/*.test.mjs` paranccsal.
