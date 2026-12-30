#!/usr/bin/env node
/*
 * Patikrina VISŲ specialių zonų (ir, pasirinktinai, požemių įėjimo 'want' taškų)
 * stačiakampių sankirtas tarpusavyje, kad "pamirštos zonos"/"persidengimo" klaidų
 * klasė (žr. claude/zinomos-klaidos-ir-sprendimai.md, 2026-12-23 ir 2026-12-30
 * skyriai) nebesikartotų.
 *
 * Naudojimas:  node scripts/check-zone-overlaps.js [kelias/iki/game.html]
 *
 * PRIVALOMA paleisti (ir gauti švarų rezultatą arba sąmoningai patvirtintą
 * "ŽINOMAS" sankirtų sąrašą ALLOWED_OVERLAPS masyve) prieš commit'inant BET KOKĮ
 * pakeitimą, kuris prideda naują zoną ar keičia esamos zonos koordinates
 * (ASX/ASY/..., GDX/GDY/..., naujus ZXXX/YYYY konstantus, ir t.t.).
 *
 * Skriptas pats išsitraukia zonų koordinates iš game.html šaltinio (regex), tad
 * jis niekada "nepasensta" atskirai nuo kodo - visada tikrina TIKRAS, einamąsias
 * reikšmes, ne čia įrašytas kopijas.
 */
const fs = require('fs');
const path = require('path');

const gameHtmlPath = process.argv[2] || path.join(__dirname, '..', 'game.html');
const src = fs.readFileSync(gameHtmlPath, 'utf8');

// Kiekvienas įrašas: [pavadinimas, regex kuris turi sugauti x,y,w,h (arba x,y,s kai w=h=s)]
// 'sSuffix' reiškia, kad plotis/aukštis duotas kaip vienas kvadrato dydis (pvz. ZS), ne atskirai W/H.
const ZONE_DEFS = [
  { name: 'REALM(R)',   re: /const RX=(\d+),RY=(\d+),RS=(\d+)/ },
  { name: 'PZ',         re: /const PZX=(\d+),PZY=(\d+),PZS=(\d+)/ },
  { name: 'LR',         re: /const LRX=(\d+),LRY=(\d+),LRS=(\d+)/ },
  { name: 'CELL',       re: /const CELLX=(\d+),CELLY=(\d+),CELLW=(\d+),CELLH=(\d+)/ },
  { name: 'ZN',         re: /const ZX=(\d+),ZY=(\d+),ZS=(\d+)/ },
  { name: 'AN',         re: /const ANX=(\d+),ANY=(\d+),ANS=(\d+)/ },
  { name: 'GD',         re: /const GDX=(\d+),GDY=(\d+),GDS=(\d+)/ },
  { name: 'NZ',         re: /const NZX=(\d+),NZY=(\d+),NZS=(\d+)/ },
  { name: 'AS',         re: /const ASX=(\d+),ASY=(\d+),ASS=(\d+)/ },
  { name: 'LEG',        re: /const LEGX=(\d+),LEGY=(\d+),LEGW=(\d+),LEGH=(\d+)/ },
];

function parseZone(def) {
  const m = src.match(def.re);
  if (!m) { console.error(`! Nepavyko rasti zonos "${def.name}" (regex nerado atitikmens) - patikrink ZONE_DEFS arba game.html.`); return null; }
  const nums = m.slice(1).map(Number);
  let x, y, w, h;
  if (nums.length === 3) { [x, y, w] = nums; h = w; } // ...S formatas (kvadratas)
  else { [x, y, w, h] = nums; }
  return { name: def.name, x, y, w, h };
}

const zones = ZONE_DEFS.map(parseZone).filter(Boolean);

// Žinomi, SĄMONINGI persidengimai - kai mažesnė zona TYČIA yra didesnės viduje,
// IR didesnės zonos generavimo/spawn/findSpot kodas ją eksplicitiškai apeina
// (žr. inLEG/inCELL/inNZ patikras genAS()/addAsGNodes()/fishTierAt()/spawnAS()/
// findSpot() viduje). Jei pridedi naują TYČINĮ persidengimą, PRIDĖK ĮRAŠĄ ČIA
// IR patikrink, kad naujos (didesnės) zonos VISAS generavimo/spawn kodas tą
// mažesnę zoną apeina (grep'ink naujos zonos "in<MAŽA>(x,y)" per visą jos kodą).
const ALLOWED_OVERLAPS = new Set([
  'AS|NZ', 'AS|LEG', 'AS|CELL',
]);

function pairKey(a, b) { return [a, b].sort().join('|'); }

function intersects(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

let unexpected = 0, known = 0;
for (let i = 0; i < zones.length; i++) {
  for (let j = i + 1; j < zones.length; j++) {
    const a = zones[i], b = zones[j];
    if (!intersects(a, b)) continue;
    const key = pairKey(a.name, b.name);
    if (ALLOWED_OVERLAPS.has(key)) {
      known++;
      console.log(`[ŽINOMAS, TYČINIS] ${a.name} (x:${a.x}-${a.x+a.w},y:${a.y}-${a.y+a.h}) persidengia su ${b.name} (x:${b.x}-${b.x+b.w},y:${b.y}-${b.y+b.h})`);
    } else {
      unexpected++;
      console.log(`[!!! NEPATIKRINTAS PERSIDENGIMAS !!!] ${a.name} (x:${a.x}-${a.x+a.w},y:${a.y}-${a.y+a.h}) PERSIDENGIA su ${b.name} (x:${b.x}-${b.x+b.w},y:${b.y}-${b.y+b.h})`);
    }
  }
}

console.log(`\nRasta zonų: ${zones.length}. Žinomų/tyčinių sankirtų: ${known}. NEPATIKRINTŲ sankirtų: ${unexpected}.`);
if (unexpected > 0) {
  console.log('\nJei šis persidengimas TYČINIS (nauja didelė zona apima seną mažą) -\n1) patikrink, kad naujos zonos VISAS generavimo/priešų/mazgų/įėjimo kodas\n   turi "in<SENA_ZONA>(x,y)" apsaugą visose vietose, kur skenuoja savo stačiakampį,\n2) tada pridėk šią porą į ALLOWED_OVERLAPS masyvą šiame skripte (su komentaru, KUR\n   patikrinai apsaugą), ir paleisk skriptą dar kartą - turi likti 0 NEPATIKRINTŲ.\nJei NETYČINIS - tai reiškia, kad naujos zonos koordinatės turi būti pakeistos į\nlaisvą, nenaudojamą plotą.');
  process.exit(1);
}
console.log('OK - jokių netikėtų zonų persidengimų nerasta.');
process.exit(0);
