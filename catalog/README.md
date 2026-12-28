# Media katalógus

A TMDB és a Seerr lekérdezéseit a Media ugyanazzal a kóddal végzi a Jetsonon és a helyi fejlesztői módban. A katalógus a desktop 163fd66 verziójából átvett adaptereken alapul. Node.js 22+ szükséges, npm-függőség nincs. Tesztelés a Media gyökeréből a `node --test catalog/*.test.mjs` paranccsal.

A szerver indítása `node catalog/http.cjs`. Környezeti változók a HC_MEDIA_TOKEN és a HC_TMDB_TOKEN (API-kulcs vagy Read Access Token). TMDB nélkül a SEERR_API_KEY használható a helyi Seerrhez. A szerver kizárólag a 127.0.0.1:8789 címen figyel, és csak a belső Bearer kulccsal hívható. A desktop helyi változata a catalog.cjs fájlt futtatja Electron segédfolyamatként, HTTP-port nélkül.

A kliensek a **POST /api/v1/media/catalog** végpontot hívják a központi API-n át.

| Művelet | JSON kérés |
| --- | --- |
| Felkapott | `{"feed":"trending"}` |
| Filmkeresés | `{"feed":"movie","query":"Példa"}` |
| Sorozatszűrés | `{"feed":"tv","filters":{"year":"2025","genre":"18","rating":"7","provider":"8"}}` |
| Szűrőértékek | `{"feed":"tv","options":"genre"}` vagy provider |
| Hamarosan | `{"feed":"soon"}` |
| Adatlap | `{"detail":"movie:42"}` |
| Évad | `{"detail":"tv:42","season":1}` |
| Megjelenések | `{"detail":"tv:42","upcoming":true}` |
| Előzetes | `{"trailer":"movie:42"}` |

A hazai mozipremier elsőbbséget kap. A sorozatokhoz a következő és az előző epizód is lekérhető. A teljes adatlap, a szűrők és a naptár TMDB-t igényelnek. A képekhez relatív útvonalat, az előzeteshez ellenőrzött YouTube-azonosítót adunk vissza.
