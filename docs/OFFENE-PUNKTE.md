# Offene Punkte aus dem Review zu v1.3.0

Stand: 26.12.2026, jeder Punkt am Code geprüft. Erledigtes ist gestrichen und steht im
Changelog.

Ein adversarisches Code-Review über acht Dimensionen (Hauptprozess, Import/OCR, reine
Logik, React, i18n/Barrierefreiheit, Datenschutz, Prompts, stille Fehler) hat 65 Funde
geliefert; jeder wurde von zwei Skeptikern gegengeprüft. Die schwerwiegenden sind behoben
(siehe Git-Historie zu v1.3.0). Was hier steht, ist bewusst offengelassen — mit dem Grund.

Reihenfolge: was am ehesten jemandem schadet, steht oben.

## Oberfläche

### Schriftgröße "sehr groß" erreicht nicht alles
`src/renderer/styles/globals.css`

Die Skalierung hängt an der Wurzel-Schriftgröße und wirkt damit auf `rem`-Werte. Texte
wachsen damit alle mit. Gut 100 kleine Symbole haben eine feste Größe (`size={12}`) und
bleiben unverändert.

## Technisch

### Renderer kann beliebige lesbare Pfade importieren
`src/main/ipc/documents.ipc.ts`

`documents:import` nimmt jeden Pfad an, den der Renderer schickt. Relevant ist das nur mit
einem kompromittierten Renderer (Sandbox, contextIsolation, strenge CSP und gesperrte
Navigation sind aktiv); Dateityp- und Größenprüfung greifen trotzdem. Bewusst so gelassen:
eine Freigabeliste müsste Drag & Drop und den Ordner-Import abbilden. (Audit 1.3.8)

### Kündigungsschreiben wird als Arbeitszeugnis benotet
`src/main/prompts/arbeitszeugnis.prompt.ts`

Ein Kündigungsschreiben, das ein Zeugnis nur ankündigt ("ein qualifiziertes
Arbeitszeugnis erhalten Sie nach Beendigung"), wird von granite4.1:8b als Zeugnis behandelt
und bekommt eine Note. Regel 5 des Prompts gibt es, sie greift hier nur nicht. Fixture
`az-kein-zeugnis` hält den Fall fest.

**Teilweise entschärft:** Fehlt jede Zufriedenheitsformel, steht jetzt unter der Note ein
Hinweis, dass sie allein auf der Einschätzung des Modells beruht. Die Note verschwindet
aber nicht – wer nur auf die Zahl schaut, sieht sie weiterhin.

### Die Formelnote fließt nicht in den Prompt zurück
`src/shared/zeugnis-formel.ts`

Die Hauptformel wird im Code ausgerechnet und daneben angezeigt, das Modell erfährt davon
nichts. Gäbe man sie ihm als Vorgabe mit, müsste es seine Begründung nicht mehr gegen die
eigene Note schreiben – genau daraus entstand "Note 1 / mangelhaft". Während der Messreihe
bewusst nicht geändert, weil sonst gegen ein bewegliches Ziel gemessen würde.

### Klausel-Radar deckt sieben von acht Mustern ab, nicht den ganzen Katalog
`src/shared/klausel-radar.ts`

Auf den Eval-Verträgen findet das Regelwerk 6 von 7 roten Klauseln. Was fehlt, sind
Klauseln, die man nur im Zusammenhang erkennt – etwa eine Inkasso-Androhung. Das bleibt
Aufgabe des Modells. Weitere Muster aufzunehmen ist billig, aber jedes zusätzliche Muster
erhöht das Risiko eines Fehlalarms, und ein Fehlalarm entwertet die echten Funde.
