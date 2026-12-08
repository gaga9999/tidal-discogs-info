# TIDAL × Discogs – Now Playing Info

Ein Userscript für **Tampermonkey** (Chrome/Edge) oder **Violentmonkey** (Firefox), das im TIDAL-Webplayer rechts oben zum aktuell laufenden Track anzeigt:

- **Erstveröffentlichung / Release-Datum** aus Discogs
- **Discogs-IDs**: Release-ID und Master-ID
- **Weitere Release-Daten**: Label, Katalog-Nr., Format, Land, Barcode, ISRC
- **TIDAL-Track-ID**
- Links zu **Discogs** (öffnet in einem neuen Tab) und zu **TIDAL**
- Weitere Pressungen als aufklappbare Trefferliste

![Beispiel](docs/preview.png)

*Beispielansicht mit Testdaten.*

> **Status: UNTESTED — no Discogs token was available during development.** The overlay, caching and token flow were tested against mocked Discogs responses, not against the live Discogs API.

## Installation

1. **Tampermonkey** installieren (Chrome/Edge) oder **Violentmonkey** (Firefox).
2. Userscript installieren:
   - Datei [`tidal-discogs-info.user.js`](tidal-discogs-info.user.js) öffnen bzw. die Raw-URL im Browser aufrufen und im Userscript-Manager auf **Installieren** klicken.
   - Alternativ den Inhalt der Datei in Tampermonkey als neues Skript einfügen.
3. **Discogs-Token** erstellen: [discogs.com/settings/developers](https://www.discogs.com/settings/developers) → *Generate new token*.
4. Auf [tidal.com](https://tidal.com) einen Track abspielen. Im Overlay auf **⚙** klicken und den Token einfügen.

Der Token wird ausschließlich lokal im Userscript-Manager gespeichert und nur an `api.discogs.com` gesendet. Er steht nicht im Repository und wird nicht an Dritte weitergegeben.

## Bedienung

| Element | Funktion |
| --- | --- |
| **⚙** | Discogs-Token setzen, ändern oder löschen |
| **− / +** | Overlay ein- und ausklappen (Jahr bleibt als Chip sichtbar) |
| **Weitere Treffer** | Andere Pressungen/Releases mit Jahr, Land und Format |
| **Discogs öffnen ↗** | Release-Seite in einem neuen Tab |
| **TIDAL ↗** | Track im TIDAL-Webplayer (bzw. Suche, falls keine ID verfügbar) |

Zusätzlich gibt es im Tampermonkey-Menü die Befehle **„Discogs-Token setzen / ändern“** und **„Overlay ein-/ausblenden“**.

## Wie es funktioniert

- **Track-Erkennung:** `navigator.mediaSession.metadata` liefert Titel, Künstler und Album. Als Fallback werden die Footer-Elemente `[data-test="footer-track-title"]` und `[data-test="footer-artist-name"]` gelesen. Das funktioniert unabhängig von TIDAL-Redesigns der Player-Oberfläche.
- **TIDAL-ID:** aus dem Footer-Link `/track/{id}`. Die ID wird nur übernommen, wenn der Footer-Titel zum MediaSession-Titel passt — sonst kann der Footer beim Track-Wechsel kurz hinterherhinken.
- **Discogs:** `GET /database/search?artist=…&track=…&type=release`, danach `GET /releases/{id}` und `GET /masters/{id}` für Datum, Label, Barcode und ISRC. Bei mehreren Künstlern wird zusätzlich mit dem ersten Künstler gesucht; Titelzusätze in Klammern werden als Variante probiert.
- **Cache:** Ergebnisse werden 7 Tage lokal gehalten (max. 250 Tracks), damit nicht bei jedem Track-Wechsel neu abgefragt wird.

Die Discogs-API verlangt für **alle** Endpunkte eine Authentifizierung. Ohne Token zeigt das Overlay daher nur die Track-Daten und eine Einrichtungshilfe.

## Sichtbarkeit gegenüber TIDAL

Das Overlay ist bewusst so gebaut, dass die TIDAL-Seite seinen Inhalt nicht auslesen kann:

- **Geschlossenes Shadow DOM** an einem anonymen `<div>` ohne ID oder Klasse. `host.shadowRoot` ist für Seitenskripte `null`; Links, IDs und Token-Input sind nicht erreichbar.
- **Keine globalen Variablen** und keine stabilen DOM-Namen, an denen sich das Overlay erkennen ließe.
- **Token und Cache liegen ausschließlich im Userscript-Speicher** (Tampermonkey/Violentmonkey), nicht im `localStorage` der TIDAL-Seite.
- **Discogs-Anfragen laufen über `GM_xmlhttpRequest`** im Userscript-Kontext, nicht über `fetch` der Seite. TIDAL sieht sie weder im Service Worker noch in Resource Timing/PerformanceObserver.
- **Tastatur- und Klick-Events** aus dem Overlay werden am Host gestoppt, damit TIDAL-Shortcuts (z. B. Leertaste = Play/Pause) beim Tippen des Tokens nicht auslösen.
- **Externe Links** öffnen mit `rel="noopener noreferrer"`, sodass kein Referrer an Discogs geht.

Grenze: Ein DOM-Overlay im selben Dokument ist für Seitenskripte prinzipiell als fremdes, anonymes Element vorhanden. TIDAL könnte ein fixes `<div>` entdecken, aber nicht dessen Inhalt, Links oder Token lesen. Vollständige Unsichtbarkeit im selben Dokument ist technisch nicht möglich; dafür wäre ein separates Fenster bzw. eine Extension-UI nötig.

## Grenzen

- Nur **Tracks** (keine Videos/Uploads), da die Discogs-Suche auf Release-Tracks basiert.
- Bei klassischen Werken, Covern und sehr generischen Titeln kann der erste Discogs-Treffer falsch sein; dafür gibt es die Liste **„Weitere Treffer“** und den manuellen Suchlink.
- Discogs erlaubt **60 Requests/Minute** (authentifiziert). Pro neuem Track fallen maximal drei Requests an, danach greift der Cache.

## Troubleshooting

**TIDAL zeigt „Es ist ein unerwarteter Fehler aufgetreten … (S6001)“ und spielt nichts ab.**
Das ist ein Playback-/DRM-Fehler von TIDAL, nicht des Userscripts. TIDAL Web benötigt **Widevine**. Viele Chromium-Builds liefern Widevine nicht mit; offizielles **Google Chrome** oder **Microsoft Edge** verwenden. Prüfen lässt sich das in der Konsole mit
`navigator.requestMediaKeySystemAccess('com.widevine.alpha', [{initDataTypes:['cenc']}])`:
ohne Widevine kommt `NotSupportedError`. Das Overlay funktioniert auch ohne Wiedergabe, solange ein Track ausgewählt ist, weil es nur die Metadaten liest.

**„Discogs lehnt den Token ab (HTTP 401/403)“**
Token neu erzeugen und über **⚙** einsetzen. Der Token muss zur Discogs-API gehören (Personal Access Token), nicht zum Login-Passwort.

**Kein Treffer**
Über **„Auf Discogs suchen“** manuell prüfen. Der Cache speichert auch „kein Treffer“ für 7 Tage; Token ändern oder Browserdaten des Userscript-Managers löschen setzt ihn zurück.

## Lizenz

Noch keine Lizenz festgelegt.
