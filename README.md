# Home Control Media

A szolgáltatás Prowlarr-kereséseket, qBittorrent-feladatokat és Jellyfin-beolvasást kezel. A külső szolgáltatások helyi portjai sorrendben 9696, 8080 és 8096.

## Indítás

Python 3.10+ szükséges, külső Python-csomag nincs. A futtató környezetben add meg a HC_MEDIA_TOKEN (legalább 32 karakter), INDEXER_ID, PROWLARR_KEY, QB_USER, QB_PASSWORD, JELLYFIN_KEY, MEDIA_UUID és MEDIA_MOUNT változókat. A kulcsokat tartsd a repón kívül.

Futtasd a `python3 -B server.py` parancsot. A munkakönyvtárban jön létre a jobs.sqlite3. Fejlesztéshez használj külön munkakönyvtárat és tesztfiókokat. Az API a 127.0.0.1:8787 címen Bearer tokent vár. A GET /media/targets és GET /media/downloads állapotot ad, a POST /media/releases/search keres, a POST /media/downloads letöltést indít.

A `python3 -B check_ncore.py` külön keresési próba. Ehhez helyi Prowlarr és engedélyezett nCore indexelő kell.

## Ellenőrzés

A repó gyökerében futtasd a `python3 -B -m unittest` parancsot. A tesztekhez nem kell Jetson vagy élő fiók.

A systemd egység és a [Jetson telepítési útmutató](https://github.com/MayerAttila/home-control/tree/main/infrastructure/jetson-media) a parent repóban található.
