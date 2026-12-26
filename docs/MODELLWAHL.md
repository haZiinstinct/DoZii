# Warum diese Modelle

Der Modellkatalog in `src/shared/model-catalog.ts` ist nicht geschätzt, sondern gemessen.
Dieses Dokument hält fest, womit — damit eine spätere Änderung weiß, wogegen sie antritt.

Messaufbau: AMD-Karte mit 12 GB, Ollama 0.33, alle Modelle Q4, `num_ctx` 8192, ein Modell
zur Zeit. Die Eval-Suiten liegen unter `eval/`, gestartet mit
`DOZII_EVAL_MODEL=<tag> npm run eval`.

## Das Ergebnis

| Stufe | Modell | wofür |
| --- | --- | --- |
| minimal / leicht | **qwen3:4b** (2,5 GB) | der Boden: läuft ohne Grafikkarte |
| mittel | **gemma4:e4b-it-qat** (6,1 GB) | Karten mit 8 GB, läuft mit Denkmodus |
| stark | **gemma4:12b** (7,6 GB) | beste Ergebnisse überhaupt, ab 10 GB VRAM |

`granite4.1:3b` bleibt als kleinster Download wählbar, wird aber nicht empfohlen.
Eine Stufe für Riesenmodelle führt DoZii bewusst nicht.

### Die mittlere Stufe: gemma4:e4b-it-qat (gemessen am 26.12.2026)

Gleiche Karte, Ollama 0.40. Drei Durchgänge mit `gemma4:e4b-it-qat`; `qwen3:4b` lief bei
Zeugnissen und Verträgen einmal, bei den Fristen dreimal:

| | qwen3:4b | gemma4:e4b-it-qat |
| --- | --- | --- |
| Bestandene Tests, Zeugnis und Vertrag | 8 von 11 | **31 von 33** |
| Zeugnisnote, mittlere Abweichung | 0,50 · 6/6 | 0,33 bis 0,50 · 18/18 |
| Kritische Klauseln gefunden | 57,1 % (4/7) | **90,5 % (19/21)** |
| davon rot eingestuft | **57,1 % (4/7)** | 42,9 % (9/21) |
| Gesamtrisiko exakt | 4/4 | 12/12 |
| Fristen-Recall, Modell allein | **90,5 % (19/21)** | 85,7 % (18/21) |
| Fristen-Recall mit Regelwerk | 100 % | 100 % |
| Sekunden je Zeugnis oder Vertrag | 37 bis 142 | **21 bis 58** |

Keines der beiden erfindet eine Frist. `gemma4:e4b-it-qat` verfehlt in jedem Durchgang
dieselbe Klagefrist, weil es im Zitat „Widerspruchssbescheid“ schreibt und die
Belegprüfung das verwirft. Das Regelwerk findet sie.

**Nur mit Denkmodus.** Ohne ihn lässt das Modell meist das Pflichtfeld `quote` weg und
kommt auf 9,5 % Recall (2/21). Deshalb steht `think: true` im Katalog. Er gilt nur für
Fristen, Zeugnis und Vertrag: Die übrigen Modi reservieren 1500 Token für die Antwort,
und der „Erste Eindruck“ bricht nach 200 ab.

`qwen3:4b` denkt auch mit `think: false` weiter, im Schnitt rund 4600 Token je Bescheid.
Erzwingt man die Antwort über ein JSON-Schema (`format`), fällt das weg und der Recall
sinkt auf 57,1 %. Ein Schema ist hier also keine Verbesserung.

**Ohne Grafikkarte** (`num_gpu: 0`, dasselbe Zeugnis): `gemma4:e4b-it-qat` schreibt 8,2
Token/s und war in 4,4 Minuten fertig, der Prompt lag dabei schon im Cache. `qwen3:4b`
kam auf 3,8 Token/s und schreibt rund dreimal so viel. Ein Einzelwert, deshalb bleibt die
leichte Stufe vorerst unverändert.

Ebenfalls gemessen und verworfen, Fristen-Recall des Modells allein:

| Modell | ohne Denkmodus | mit Denkmodus |
| --- | --- | --- |
| qwen3.5:4b | 61,9 % | 57,1 %, drei von sechs Antworten leer (Fenster voll) |
| ministral-3:8b | 57,1 % | kennt keinen |

**Achtung beim Vergleichen:** `eval/deadlines.eval.ts` misst seit dem 13.10.2026
Regelwerk und Modell zusammen, und das Regelwerk findet auf diesen Bescheiden alle
sieben Fristen allein. Der Recall der Suite unterscheidet Modelle deshalb nicht mehr.
Die Tabellen weiter unten stammen von davor.

### Warum die Mitte vorher leer war

Sie war mit `granite4.1:8b` besetzt — bis alle drei Suiten mit korrektem Kontextfenster
neu gemessen wurden:

| | Zeugnis | Verträge | Fristen |
| --- | --- | --- | --- |
| **qwen3:4b** (2,5 GB) | **0,33 · 6/6** | **57,1 % · 3/4** | **100 %** |
| granite4.1:8b (5,3 GB) | 0,83 · 5/6 | 42,9 % · 2/4 | 85,7 %, eine erfundene Frist |
| **gemma4:12b** (7,6 GB) | **0,00 · 6/6** | **100 % · 4/4** | **100 %** |

Das 8B verliert auf **jeder** Suite gegen ein Modell von weniger als halber Größe und
benotet zusätzlich ein Kündigungsschreiben als Zeugnis — was die beiden anderen korrekt
als Nicht-Zeugnis erkennen. Eine Stufe, die 2,8 GB mehr kostet und nichts besser macht,
ist keine Stufe.

Praktische Folge damals: Wer eine 8-GB-Karte hatte, bekam `qwen3:4b` statt `granite4.1:8b`
empfohlen. Das ist kein Rückschritt, sondern die Korrektur einer Empfehlung, die auf
Zahlen aus einer Fehlkonfiguration beruhte.

### Und der Nachfolger? Gemessen, aber nicht empfohlen

Die Lücke zwischen 4 und 9 GB VRAM betrifft die verbreitetsten Karten. Einziger Kandidat
der passenden Größe ist `qwen3:8b` (4,9 GB, braucht 6,4 GB VRAM) — aus der Familie, die
hier alles gewonnen hat. Das Kriterium war **vor** der Messung festgelegt: mindestens zwei
von drei Suiten deutlich besser als `qwen3:4b`.

| | Zeugnis | Verträge | Fristen (Recall) |
| --- | --- | --- | --- |
| qwen3:4b | 0,33 · 89,7 % | 57,1 % · 3/4 | **100 %** |
| qwen3:8b | **0,17 · 96,0 %** | **85,7 % · 4/4** | 71,4 % |

Nach dem Kriterium hätte es gewonnen. Das Kriterium war falsch — es gewichtet die drei
Suiten gleich, und das sind sie nicht. Eine übersehene Frist ist irreversibel: Die
Klagefrist läuft ab. Eine übersehene Vertragsklausel ist ärgerlich, aber meist noch
verhandelbar oder anfechtbar. Zwei von sieben Fristen zu verfehlen ist als **Voreinstellung**
nicht zu verantworten; dazu benotet es ein Kündigungsschreiben als Zeugnis, was `qwen3:4b`
korrekt ablehnt.

Deshalb steht es im Katalog als wählbar mit ehrlichem Hinweis, aber ohne Stufe. Wer weiß,
dass er vor allem Verträge prüft, trifft die Wahl bewusst.

### Die Kandidaten vom September 2026

Vier Kandidaten aus vier verschiedenen Familien, alle in der passenden Größe (4,7 bis
5,3 GB, also für 8-GB-Karten). Gesiebt wurde an den **Fristen**, weil dort ein Fehler am
schwersten wiegt:

| Modell | Größe | Fristen: Precision / Recall | |
| --- | --- | --- | --- |
| **qwen3:4b** | **2,5 GB** | **100 % / 100 %** | der Boden |
| qwen3:8b | 4,9 GB | 100 % / 71,4 % | findet zwei von sieben nicht |
| granite4.1:8b | 5,0 GB | 85,7 % / 85,7 % | erfindet eine Frist |
| command-r7b | 4,7 GB | 66,7 % / 57,1 % | erfindet ein Zitat |
| aya-expanse:8b | 4,7 GB | 50 % / 42,9 % | **erfindet eine Frist im Bescheid ohne Frist** |

Keiner erreicht das Modell, das weniger als halb so groß ist. Drei von vieren erfinden
Fristen oder Belegstellen — der gefährlichste Fehler, den dieses Werkzeug machen kann.

Die Lehre: Modellqualität wächst nicht linear mit der Größe, und für die zwei Aufgaben,
auf die es hier ankommt — wörtlich belegen und nichts erfinden — ist `qwen3:4b`
außergewöhnlich gut. Eine mittlere Stufe aufzunehmen, nur damit die Tabelle vollständig
aussieht, würde 8-GB-Karten schlechter stellen als heute.

**Wer erneut sucht**, sollte an den Fristen sieben (`eval/deadlines.eval.ts`, drei Minuten
pro Modell) und die anderen Suiten erst danach laufen lassen.

## Gibt es einen Boden unter qwen3:4b?

Nein. Gemessen, weil Rechner mit 4 bis 6 GB RAM sonst ein Modell empfohlen bekommen, das
die App selbst als zu gross markiert:

| Modell | Größe | Note | Halluzination | Fristen Recall / Precision |
| --- | --- | --- | --- | --- |
| qwen3:1.7b | 1,4 GB | 1,83 · 3 von 6 | **40 %** | 57,1 % / 80 % |
| llama3.2:3b | 2,0 GB | 1,33 · 4 von 6 | **50 %** | 42,9 % / 50 % |
| granite4.1:3b | 2,1 GB | 1,17 · 4 von 6 | 31 % | 42,9 % |
| **qwen3:4b** | 2,5 GB | **0,33 · 6 von 6** | **10 %** | **100 % / 100 %** |

`qwen3:1.7b` erfindet zwei von fünf Belegzitaten. `llama3.2:3b` die Hälfte, und es dichtet
dem Bescheid ohne Rechtsbehelfsbelehrung eine Frist an — dessen `heavyModeCapable: false`
stand bis dahin als ungeprüfte Annahme im Katalog und ist damit bestätigt. Beide sind
nicht mehr im Katalog, ebenso wenig `qwen2.5:7b` (32K Kontext, von 2024, durch
granite4.1:8b in jeder Hinsicht ersetzt).

Die Folge für schwache Rechner: Es gibt nichts Besseres als `qwen3:4b`, also wird es auch
dort empfohlen — und der RAM-Hinweis **warnt**, statt den Download zu sperren. Die 8 GB
sind eine Komfortschätzung (Modellgröße mal zwei, mindestens 8), kein hartes Limit: 2,5 GB
Modell laufen auf einem 6-GB-Rechner. Gesperrt wurde vorher ausgerechnet das Modell, das
dieselbe App demselben Rechner als Empfehlung anzeigte.

## Die Leitlinie

Das schwächste Modell muss **alle** Funktionen bedienen können. Ein schwacher Rechner soll
langsamer sein, nicht schlechter. Nach oben endet der Katalog dort, wo ein gutes
Gaming-Notebook aufhört — größere Modelle bringen der Zielgruppe nichts, weil sie sie
nicht laden kann.

## Ein Vorbehalt zu den Qualitätszahlen

Die Suiten fuhren mit festen 8192 Tokens Kontext. Das ist die **Untergrenze** der App, nicht
das, was sie wählt. Beim Zeugnis-Modus belegt allein das Prompt-Gerüst rund 4300 Tokens,
die Antwort braucht gemessen 5000 bis 6000 — bei 8192 blieb für das Zeugnis selbst nichts
übrig, und Ollama schiebt beim Schreiben den Anfang des Prompts hinaus.

Gemessen wurde damit ein Zustand, den kein Nutzer hat. Die Ausfälle der kleinen Modelle
sind zum Teil keine Modellschwäche, sondern diese Fehlkonfiguration; dass gemma4:12b unter
diesem Handicap trotzdem fehlerfrei benotet, ist mehr wert, als die Tabelle zeigt.

Behoben in `RESPONSE_RESERVE_TOKENS` / `responseReserveTokens()`; die Eval rechnet das
Fenster seither wie die App (`eval/lib/context.ts`).

Die Zeugnisse der beiden Boden-Kandidaten sind danach **neu gemessen** worden, und das
Ergebnis ist drastisch — dieselbe Datei, dasselbe Modell, nur 12288 statt 8192 Token:

| Modell | Note mit 8192 | Note mit korrektem Fenster |
| --- | --- | --- |
| qwen3:4b | 0 von 6 auswertbar | **0,33 · 6 von 6** |
| granite4.1:3b | 1,33 · 4 von 6 | 1,17 · 4 von 6 |

Die Verträge sind inzwischen ebenfalls neu gemessen, und der Effekt ist derselbe:

| Verträge, kritische Klauseln | mit 8192 | mit korrektem Fenster |
| --- | --- | --- |
| qwen3:4b | 42,9 % | 57,1 % |
| gemma4:12b | 57,1 % | **100 %** |
| granite4.1:8b | 71,4 % | 42,9 % |

Beim 8B ging der Wert zurück. Ein Einzellauf bei Temperatur 0,15 streut; entscheidend ist,
dass es auch im besten Fall keine Stufe rechtfertigt, wenn es auf den anderen beiden
Suiten klar hinter dem halb so großen Modell liegt.

Die **Fristen** brauchten keine Neumessung: dort fahren Eval und App beide mit 8192, weil
die Extraktion ein eigener kurzer Prompt mit kurzer Antwort ist.

## Qualität

| Modell | Zeugnisnote | Verträge: Klauseln / Risiko | Fristen: Recall |
| --- | --- | --- | --- |
| granite4.1:3b | 1,17 · 4 von 6, Halluzination 30,8 % | 28,6 % / 1 von 4 | 42,9 %, zweimal gar nichts |
| **qwen3:4b** | **0,33 · 6 von 6**, Halluzination 10,3 % | 42,9 % / **4 von 4** | **100 %** |
| gemma3:4b | 1,83 daneben | — | — |
| granite4.1:8b | 0,83 daneben | **71,4 %** / 2 von 4 | 85,7 %, eine erfundene Frist |
| gemma4:12b | **0,00 · 6 von 6** | 57,1 % / 3 von 4 | **100 %** |

Zwei Befunde stechen heraus.

**Die Zeugnisnote bekommt kein Modell zuverlässig hin.** Alle getesteten Modelle zitieren
die Zufriedenheitsformel korrekt und rechnen sie falsch um: granite4.1:8b las „stets zu
unserer vollsten Zufriedenheit" und nannte das Note 4, gemma3:4b Note 5 — richtig ist 1.
granite4.1:3b antwortete bei fünf von sechs Zeugnissen stumpf mit einer Drei. Die
Zuordnung Wendung → Note ist aber eine feste Tabelle, keine Ermessensfrage, und steht
deshalb seit `src/shared/zeugnis-formel.ts` im Code.

**Erfundene Fristen sind gefährlicher als fehlende.** granite4.1:8b meldete beim Bescheid
ohne Rechtsbehelfsbelehrung eine Frist, die es nicht gibt. granite4.1:3b fand bei zwei von
sechs Bescheiden überhaupt keine. Beides ist nicht hinnehmbar, wenn davon eine Klagefrist
abhängt.

## Was ohne Modell erledigt wird

Auf denselben Dokumenten, ohne jede Rechenzeit und auf jedem Rechner gleich:

| Aufgabe | bestes Modell | Regelwerk |
| --- | --- | --- |
| Hauptformel → Note | 0,83 Noten daneben | **5 von 6 exakt** |
| rote Vertragsklauseln | 5 von 7 | **6 von 7** |
| Gesamtrisiko | 2 von 4 | **4 von 4**, kein Fehlalarm |
| Fristdatum | 85,7 %, eine Erfindung | **jedes gefundene exakt**, keine Erfindung |

Damit verschiebt sich, was das Modell überhaupt leisten muss: verständliches Deutsch
schreiben, versteckte Codes erklären, Klauseln jenseits des Regelwerks finden, Briefe
entwerfen. Das können kleine Modelle deutlich besser als exaktes Extrahieren und Benoten.
Der Boden durfte deshalb kleiner ausfallen, als die ersten Zahlen nahegelegt hatten.

Was das Regelwerk **nicht** kann, steht in `docs/OFFENE-PUNKTE.md`. Es ersetzt die
Modellanalyse nicht, es sichert einen Boden.

## Tempo

### Kurzer Prompt, Token pro Sekunde

| Modell | GPU Ausgabe / Prompt | CPU Ausgabe / Prompt |
| --- | --- | --- |
| granite4.1:3b | 79,7 / 1181 | 11,9 / 113 |
| qwen3:4b | 98,1 / 511 | 10,6 / 100 |
| gemma3:4b | 96,2 / 1284 | 12,1 / 120 |
| granite4.1:8b | 59,9 / 361 | 5,1 / 49 |
| gemma4:12b | 17,3 / 90 (unplausibel, siehe unten) | 4,2 / 36 |

### Echtes Arbeitszeugnis, ganzer Durchlauf

Die Tabelle oben misst einen kurzen Prompt. Das ist nicht die Arbeit, die DoZii macht,
und der Unterschied ist groß genug, dass die daraus abgeleiteten Zeiten falsch waren.
Deshalb dasselbe noch einmal mit einem echten Zeugnis, `qwen3:4b`, `num_gpu: 0`,
`num_ctx: 12288`:

| | |
| --- | --- |
| Prompt | 5216 Token in 72 s (72 Token/s) |
| Ausgabe | 7220 Token in 1338 s (**5,4 Token/s**) |
| Gesamt | **1414 s, rund 24 Minuten** |

Die Ausgabe ist damit nur halb so schnell wie im kurzen Test — bei 12288 Kontext muss
jedes Token über mehrere tausend vorherige hinwegsehen, und genau das kostet auf der CPU.
Wer aus einem kurzen Prompt hochrechnet, unterschätzt die Laufzeit um den Faktor zwei;
wer zusätzlich die Ausgabelänge unterschätzt, um deutlich mehr. Eine frühere Fassung
dieses Dokuments nannte hier „gut eine Minute pro Zeugnis". Das war um mehr als den
Faktor zwanzig daneben.

Dazu kommt die Ladezeit. Zwei Läufe auf derselben Maschine:

- Modelldatei im Dateicache: erste Antwortkopfzeile nach **76 s**
- Modelldatei kalt von der Platte: nach **250 s**

Der zweite Fall ist der Normalfall nach dem Hochfahren — und er liegt vier Sekunden unter
dem Fünf-Minuten-Limit von Nodes `fetch`. Das erklärt, warum der CPU-Pfad mal lief und
mal mit „fetch failed" abbrach; siehe `getClient()` in
`src/main/services/ollama-client.service.ts`.

### Was daraus folgt

**Ohne brauchbare Grafikkarte höchstens die leichte Stufe**, unabhängig davon, wie viel
Arbeitsspeicher der Rechner hat (`determineProfile` in `src/shared/hardware-profile.ts`).
Vorher bekam ein Rechner mit 32 GB RAM und ohne Karte das 8B empfohlen — das wäre nach
dem Verhältnis der kurzen Tests (5,1 gegen 10,6) noch einmal rund doppelt so langsam,
also etwa eine Dreiviertelstunde pro Zeugnis. Diese Zahl ist hochgerechnet, nicht
gemessen; gemessen ist nur, dass schon die leichte Stufe 24 Minuten braucht.

Ehrlich bleibt damit: **reiner CPU-Betrieb ist benutzbar, aber nicht angenehm.** Ein
Zeugnis ist eine Kaffeepause, kein Knopfdruck. Die Alternative wäre, den CPU-Pfad ganz zu
sperren — dann bliebe der, der keine Karte hat, mit seinem Bescheid allein. Deshalb
bleibt er drin, und deshalb sagt die App vorher, woran sie ist.

Gemessen auf einer Maschine mit Grafikkarte, bei der die Karte per `num_gpu: 0`
abgeschaltet wurde. Ein Rechner, der nie eine hatte, kann langsamer oder schneller sein —
genau dafür gibt es den Diagnosebericht.

Der GPU-Wert für gemma4:12b widerspricht den Eval-Laufzeiten — dort lag gemma4 bei den
Fristen sogar vor dem 8B. Vermutlich war das 8,4-GB-Modell während dieser einen Messung
nicht vollständig auf der Karte. Die Zahl ist deshalb nicht verwendet worden.

## Denkmodelle

qwen3:4b lieferte bei allen sieben Zeugnissen nichts Verwertbares — keine Note, kein
Zitat. Dasselbe Modell war bei den Fristen mit 100 % Precision und Recall das beste im
Feld und erkannte als einziges den Bescheid ohne Frist korrekt als fristlos.

Der Unterschied ist der Denkmodus: qwen3 stellt seiner Antwort einen `<think>`-Block
voran, hinter dem die strenge JSON-Suche nichts mehr findet. DoZii schaltet den Denkmodus
jetzt ab (`think: false`) und entfernt einen trotzdem durchgerutschten Block, bevor
ausgewertet oder gespeichert wird. Gegengeprüft: auch Modelle ohne Denkmodus, etwa
llama3.2:3b, nehmen die Option widerspruchslos an.

## Eine Warnung zu den Kennzahlen

Die Auswertung meldete zwischenzeitlich „Mittlere Notenabweichung: 0.00 Noten", obwohl
das Modell gar nichts geliefert hatte — der Mittelwert lief über null Messwerte. Eine
Kennzahl, die bei Totalausfall am besten aussieht, ist schlimmer als gar keine. Leere
Stichproben stehen seitdem als `n/a` da, und die Notenabweichung nennt, über wie viele
Zeugnisse sie geht.
