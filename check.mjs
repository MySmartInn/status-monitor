#!/usr/bin/env node
/*
 * Durum sayfasi icin dis izleme (status.mysmartinn.com, incident.io). GitHub Actions'ta 5 dakikada bir calisir
 * (ayri, herkese acik izleme deposu; sunucumuz coktugunde de calismaya devam etsin diye sunucuda DEGIL).
 *
 * Her hedef: istek + beklenen cevap. Ilk deneme basarisizsa 20 sn sonra bir daha denenir (tek seferlik takilma olay
 * acmasin). Kapali olan hedef icin incident.io HTTP uyari kaynagina "firing", duzelince "resolved" gonderilir.
 * incident.io'da uyari kurali olay acar, workflow durum sayfasina yazar (docs/moduller/yardim.md → Durum sayfasi).
 *
 * Ortam: INCIDENT_ALERT_URL (https://api.incident.io/v2/alert_events/http/<id>), INCIDENT_ALERT_TOKEN (Bearer).
 * Ikisi yoksa yalniz olcer ve yazar (deneme modu). STATE_FILE: onceki calismanin durumu (Actions cache ile tasinir).
 * Bagimlilik yok (Node 20+ fetch).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const targets = JSON.parse(readFileSync(join(here, "targets.json"), "utf8"));
const stateFile = process.env.STATE_FILE || join(here, "state.json");
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const alertUrl = process.env.INCIDENT_ALERT_URL;
const alertToken = process.env.INCIDENT_ALERT_TOKEN;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Tek deneme: hata metni ya da null (saglikli). */
async function probe(t) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), (t.timeoutSec ?? 15) * 1000);
  try {
    const res = await fetch(t.url, {
      method: t.method ?? "GET",
      headers: { "user-agent": "smartinn-status-monitor", ...(t.body ? { "content-type": "application/json" } : {}) },
      body: t.body ? JSON.stringify(t.body) : undefined,
      redirect: "follow",
      signal: ctl.signal,
    });
    const want = t.expectStatus ?? 200;
    if (res.status !== want) return `HTTP ${res.status} (beklenen ${want})`;
    if (t.expectJson) {
      const body = await res.json().catch(() => null);
      for (const [path, value] of Object.entries(t.expectJson)) {
        const got = path.split(".").reduce((o, k) => (o == null ? undefined : o[k]), body);
        if (got !== value) return `${path} = ${JSON.stringify(got)} (beklenen ${JSON.stringify(value)})`;
      }
    }
    return null;
  } catch (err) {
    return err.name === "AbortError" ? `zaman asimi (${t.timeoutSec ?? 15} sn)` : String(err.cause?.code ?? err.message);
  } finally {
    clearTimeout(timer);
  }
}

async function send(event) {
  if (!alertUrl || !alertToken) {
    console.log(`[deneme] ${event.status}: ${event.title}`);
    return;
  }
  const res = await fetch(alertUrl, {
    method: "POST",
    headers: { authorization: `Bearer ${alertToken}`, "content-type": "application/json" },
    body: JSON.stringify(event),
  });
  if (!res.ok) throw new Error(`incident.io ${res.status}: ${await res.text()}`);
}

// Deneme (MONITOR_TEST=1, Actions'ta elle calistirirken "test" secenegi): olcmez; incident.io'ya bir deneme uyarisi
// gonderir, 30 sn sonra kapatir. Zincirin (kaynak → kural → olay → durum sayfasi) uctan uca denenmesi icin.
if (process.env.MONITOR_TEST === "1") {
  const key = `test-${new Date().toISOString()}`;
  const base = { title: "Test alert (smartinn monitor)", deduplication_key: key, metadata: { component: "APIs", target: "test" } };
  await send({ ...base, status: "firing", description: "Test from the status monitor. Resolves in 30 seconds." });
  console.log("deneme uyarisi gonderildi; 30 sn sonra kapanacak");
  await sleep(30_000);
  await send({ ...base, status: "resolved" });
  console.log("deneme uyarisi kapatildi");
  process.exit(0);
}

let failedSends = 0;
for (const t of targets) {
  let error = await probe(t);
  if (error) {
    await sleep(20_000);
    error = await probe(t);
  }
  const prev = state[t.id];
  const now = new Date().toISOString();
  try {
    if (error) {
      // Kesinti baslangici anahtara girer: ayni kesinti tek uyari, sonraki kesinti yeni uyari.
      const since = prev?.down ? prev.since : now;
      await send({
        status: "firing",
        title: `${t.name} is unreachable`,
        description: `${t.url}\n\n${error}\n\nSince ${since}`,
        deduplication_key: `${t.id}-${since}`,
        source_url: t.url,
        metadata: { component: t.component, target: t.id },
      });
      state[t.id] = { down: true, since, error, checkedAt: now };
      console.log(`KAPALI ${t.id}: ${error}`);
    } else {
      if (prev?.down) {
        await send({
          status: "resolved",
          title: `${t.name} is unreachable`,
          deduplication_key: `${t.id}-${prev.since}`,
          source_url: t.url,
          metadata: { component: t.component, target: t.id },
        });
      }
      state[t.id] = { down: false, checkedAt: now };
      console.log(`acik   ${t.id}`);
    }
  } catch (err) {
    failedSends++;
    console.error(`uyari gonderilemedi (${t.id}): ${err.message}`);
    // Durum yazilmaz: sonraki calisma ayni gecisi yeniden dener.
  }
}
writeFileSync(stateFile, JSON.stringify(state, null, 2) + "\n");
// Site kapali diye is kirmizi olmaz; yalniz incident.io'ya ulasilamazsa (uyari kayboldu) kirmizi.
process.exitCode = failedSends ? 1 : 0;
