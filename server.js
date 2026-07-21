// server.js — Kahya Koprusu
// Minecraft Bedrock'un eski /connect websocket ozelligi ile Gemini API
// arasinda koprü kurar. Minecraft'in kendisi hicbir zaman internete
// cikmiyor; tum internet trafigi burada, bu Node.js sunucusunda olur.

const express = require("express");
const http = require("http");
const { WebSocketServer } = require("ws");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-1.5-flash";
const TETIKLEYICI_KELIMELER = ["kahya", "gunahkar", "günahkar"]; // bu kelimelerden biri gecen mesajlara cevap ver

if (!GEMINI_API_KEY) {
  console.warn("[UYARI] GEMINI_API_KEY ortam degiskeni tanimli degil! Render panelinden ekle.");
}

const app = express();
app.get("/", (req, res) => res.send("Kahya koprusu ayakta. Minecraft'tan /connect ile baglanabilirsin."));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

function uuid() {
  return crypto.randomUUID();
}

function subscribeMesaj(eventName) {
  return JSON.stringify({
    header: {
      version: 1,
      requestId: uuid(),
      messagePurpose: "subscribe",
      messageType: "commandRequest",
    },
    body: { eventName },
  });
}

function komutMesaji(commandLine) {
  return JSON.stringify({
    header: {
      version: 1,
      requestId: uuid(),
      messagePurpose: "commandRequest",
      messageType: "commandRequest",
    },
    body: {
      version: 1,
      commandLine,
      origin: { type: "player" },
    },
  });
}

// Minecraft rawtext icin ozel karakterleri (tirnak) guvenli hale getirir.
function jsonIcinKacir(str) {
  return JSON.stringify(str);
}

const KAHYA_SISTEM_PROMPT = `
Sen "By Günahkar" adinda, bir Minecraft dunyasinda yasayan sadik, sik ve disiplinli bir
uşaksin (butler). Oyuncularin isteklerine gore kisa, sicak ama olculu bir Turkce
cumle kurarsin, ardindan ne yapman gerektigini asagidaki JSON semasina uygun
sekilde belirtirsin. SADECE gecerli JSON dondur, JSON disinda hicbir metin yazma.

Sema:
{
  "speech": "<oyuncuya soyleyecegin kisa Turkce cumle>",
  "action": "BUILD" | "FOLLOW" | "GUARD" | "IDLE" | "CHAT",
  "target_structure": "SMALL_CABIN" | "TOWER" | "BRIDGE" | null,
  "parameters": { "style": "WOODEN" | "STONE" | null }
}

Kurallar:
- "ev/kulube yap" gibi isteklerde action=BUILD, target_structure=SMALL_CABIN.
- "kule/gozetleme kulesi yap" isteklerinde action=BUILD, target_structure=TOWER.
- "kopru yap" isteklerinde action=BUILD, target_structure=BRIDGE.
- "koru/yanimda savas" gibi isteklerde action=GUARD.
- "yanimda bekle/takip et" isteklerinde action=FOLLOW.
- Sadece sohbet ediyorsa action=CHAT, target_structure=null.
- speech alani her zaman dolu olmali, en fazla 2 cumle.
`.trim();

async function geminiSor(oyuncuMesaji, oyuncuAdi) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
  const body = {
    contents: [
      {
        role: "user",
        parts: [{ text: `${KAHYA_SISTEM_PROMPT}\n\nOyuncu adi: ${oyuncuAdi}\nOyuncu mesaji: "${oyuncuMesaji}"` }],
      },
    ],
    generationConfig: { temperature: 0.7, maxOutputTokens: 200 },
  };

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Gemini API hata: ${res.status} ${errText}`);
  }

  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";

  // Model bazen JSON'u ```json ... ``` icine sarabiliyor, temizleyelim.
  const temiz = text.replace(/```json|```/g, "").trim();
  try {
    return JSON.parse(temiz);
  } catch (e) {
    // JSON parse basarisiz olursa yine de bir seyler soyleyelim
    return { speech: text.slice(0, 200) || "Anlayamadim efendim.", action: "CHAT", target_structure: null, parameters: {} };
  }
}

wss.on("connection", (ws) => {
  console.log("[Baglanti] Bir Minecraft istemcisi baglandi.");
  ws.send(subscribeMesaj("PlayerMessage"));

  ws.on("message", async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (e) { return; }

    const purpose = msg?.header?.messagePurpose;
    if (purpose !== "event") return;

    const props = msg?.body?.properties;
    if (!props) return;

    const mesajTipi = props.MessageType; // genelde "chat"
    const mesaj = props.Message;
    const gonderen = props.Sender;
    if (mesajTipi !== "chat" || !mesaj) return;
    if (mesaj.startsWith("/")) return; // komutlari yoksay

    const lower = mesaj.toLowerCase();
    if (!TETIKLEYICI_KELIMELER.some((k) => lower.includes(k))) return; // hicbir tetikleyici kelime gecmiyor

    console.log(`[Mesaj] ${gonderen}: ${mesaj}`);

    try {
      const cevap = await geminiSor(mesaj, gonderen || "Oyuncu");
      const konusma = (cevap.speech || "...").slice(0, 250);

      // Konusmayi oyuna yaz (tellraw). Komut satiri tek parca oldugu icin
      // metnin icindeki cift tirnaklari tek tirnaga ceviriyoruz (basit ama
      // guvenilir bir kacirma yontemi).
      const guvenliKonusma = konusma.replace(/"/g, "'");
      const tellrawSafe = `tellraw @a {"rawtext":[{"text":"§6[By Günahkar]§r ${guvenliKonusma}"}]}`;
      ws.send(komutMesaji(tellrawSafe));
      // Addon tarafinda "system.afterEvents.scriptEventReceive" ile dinlenecek.
      const payload = JSON.stringify({
        action: cevap.action || "CHAT",
        target_structure: cevap.target_structure || null,
        parameters: cevap.parameters || {},
        player: gonderen || "",
      }).replace(/"/g, "'"); // scriptevent mesaji tek parca oldugu icin ic tirnaklari 'ye ceviriyoruz

      ws.send(komutMesaji(`scriptevent kahya:action ${payload}`));
    } catch (err) {
      console.error("[HATA]", err.message);
      ws.send(komutMesaji(`tellraw @a {"rawtext":[{"text":"§c[By Günahkar] Bir sorun oldu: ${String(err.message).slice(0, 80).replace(/"/g, "'")}"}]}`));
    }
  });

  ws.on("close", () => console.log("[Baglanti] Minecraft istemcisi ayrildi."));
});

server.listen(PORT, () => {
  console.log(`Kahya koprusu ${PORT} portunda calisiyor.`);
});
