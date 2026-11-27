import { getStore } from "@netlify/blobs";
import type { Config, Context } from "@netlify/functions";
import { randomBytes, randomInt } from "node:crypto";

type Player = { id: string; name: string; secret: string; at: number };
type Settings = { rounds: number; correct: number; fooled: number };
type Meta = { hostKey: string; round: number; created: number; settings?: Settings; ended?: boolean };
const DEFAULTS: Settings = { rounds: 5, correct: 4, fooled: 1 };
const int = (v: unknown, min: number, max: number, dflt: number) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
};
type Round = { word: string; definition: string; released: boolean; order: string[] | null; votes?: Record<string, string> };

const db = () => getStore({ name: "dictionary-game", consistency: "strong" });
const rid = (n = 9) => randomBytes(n).toString("base64url");
const hex = (n: number) => randomBytes(n).toString("hex");
const json = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "cache-control": "no-store" } });
const fail = (msg: string, status = 400) => json({ error: msg }, status);
const clean = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);
const okId = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{6,40}$/.test(v);

function shuffle<T>(a: T[]) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const metaKey = (g: string) => `g/${g}/meta`;
const roundKey = (g: string, n: number) => `g/${g}/round/${n}`;
const subPrefix = (g: string, n: number) => `g/${g}/sub/${n}/`;
const playerPrefix = (g: string) => `g/${g}/p/`;

// One blob per player and per submission, so simultaneous joins and submits never overwrite each other.
async function loadAll<T>(prefix: string) {
  const s = db();
  const { blobs } = await s.list({ prefix });
  const out: Record<string, T> = {};
  await Promise.all(
    blobs.map(async (b) => {
      const v = (await s.get(b.key, { type: "json" })) as T | null;
      if (v) out[b.key.slice(prefix.length)] = v;
    }),
  );
  return out;
}

async function loadSubs(g: string, n: number) {
  const raw = await loadAll<{ text: string }>(subPrefix(g, n));
  return Object.fromEntries(Object.entries(raw).map(([id, v]) => [id, v.text]));
}

async function loadPlayers(g: string) {
  const raw = await loadAll<Player>(playerPrefix(g));
  return Object.values(raw)
    .sort((a, b) => a.at - b.at)
    .map((p) => ({ id: p.id, name: p.name }));
}

async function getMeta(g: unknown) {
  if (!okId(g)) return null;
  return (await db().get(metaKey(g), { type: "json" })) as Meta | null;
}
async function hostMeta(g: unknown, k: unknown) {
  const meta = await getMeta(g);
  return meta && okId(k) && meta.hostKey === k ? meta : null;
}

export default async (req: Request, context: Context) => {
  const action = context.params.action;
  const url = new URL(req.url);
  const s = db();
  let body: any = {};
  if (req.method === "POST") {
    try { body = await req.json(); } catch { return fail("Bad request"); }
  }

  // ---------- game master ----------
  if (action === "create" && req.method === "POST") {
    const g = rid(6);
    const settings: Settings = {
      rounds: int(body.rounds, 1, 50, DEFAULTS.rounds),
      correct: int(body.correct, 0, 100, DEFAULTS.correct),
      fooled: int(body.fooled, 0, 100, DEFAULTS.fooled),
    };
    const meta: Meta = { hostKey: rid(12), round: 0, created: Date.now(), settings };
    await s.setJSON(metaKey(g), meta);
    return json({ g, k: meta.hostKey });
  }

  // Conclude the game at any point (or resume it).
  if (action === "end" && req.method === "POST") {
    const meta = await hostMeta(body.g, body.k);
    if (!meta) return fail("Game not found", 404);
    meta.ended = !body.resume;
    await s.setJSON(metaKey(body.g), meta);
    return json({ ok: true });
  }

  if (action === "remove" && req.method === "POST") {
    const meta = await hostMeta(body.g, body.k);
    if (!meta) return fail("Game not found", 404);
    if (!/^[0-9a-f]{8}$/.test(String(body.id))) return fail("Bad request");
    await s.delete(playerPrefix(body.g) + body.id);
    return json({ ok: true });
  }

  // Step 1: the game master saves the real definition and the word. Players see nothing yet.
  if (action === "round" && req.method === "POST") {
    const meta = await hostMeta(body.g, body.k);
    if (!meta) return fail("Game not found", 404);
    const word = clean(body.word, 60);
    const definition = clean(body.definition, 500);
    if (!word || !definition) return fail("Real definition and word are both required");
    // Picking a different word before sending it replaces the unsent round rather than using one up.
    const prev = meta.round ? ((await s.get(roundKey(body.g, meta.round), { type: "json" })) as Round | null) : null;
    if (!prev || prev.released) meta.round += 1;
    meta.ended = false;
    const round: Round = { word, definition, released: false, order: null };
    await s.setJSON(roundKey(body.g, meta.round), round);
    await s.setJSON(metaKey(body.g), meta);
    return json({ ok: true });
  }

  // Step 2: send the word to everyone who has signed in.
  if (action === "release" && req.method === "POST") {
    const meta = await hostMeta(body.g, body.k);
    if (!meta || !meta.round) return fail("Game not found", 404);
    const round = (await s.get(roundKey(body.g, meta.round), { type: "json" })) as Round;
    round.released = true;
    await s.setJSON(roundKey(body.g, meta.round), round);
    return json({ ok: true });
  }

  if (action === "shuffle" && req.method === "POST") {
    const meta = await hostMeta(body.g, body.k);
    if (!meta || !meta.round) return fail("Game not found", 404);
    const round = (await s.get(roundKey(body.g, meta.round), { type: "json" })) as Round;
    if (body.reopen) {
      round.order = null;
    } else {
      const subs = await loadSubs(body.g, meta.round);
      round.order = shuffle(["real", ...Object.keys(subs)]);
    }
    await s.setJSON(roundKey(body.g, meta.round), round);
    return json({ ok: true });
  }

  // Who guessed which card: { playerId: cardId }, where cardId is a player id or "real".
  if (action === "votes" && req.method === "POST") {
    const meta = await hostMeta(body.g, body.k);
    if (!meta || !meta.round) return fail("Game not found", 404);
    const votes: Record<string, string> = {};
    const entries = body.votes && typeof body.votes === "object" ? Object.entries(body.votes) : [];
    for (const [who, card] of entries.slice(0, 80)) {
      if (/^[0-9a-f]{8}$/.test(who) && (card === "real" || /^[0-9a-f]{8}$/.test(String(card)))) votes[who] = String(card);
    }
    const round = (await s.get(roundKey(body.g, meta.round), { type: "json" })) as Round;
    round.votes = votes;
    await s.setJSON(roundKey(body.g, meta.round), round);
    return json({ ok: true });
  }

  if (action === "state" && req.method === "GET") {
    const g = url.searchParams.get("g");
    const meta = await hostMeta(g, url.searchParams.get("k"));
    if (!meta) return fail("Game not found", 404);
    let round: Round | null = null;
    let subs: Record<string, string> = {};
    if (meta.round) {
      round = (await s.get(roundKey(g!, meta.round), { type: "json" })) as Round | null;
      subs = await loadSubs(g!, meta.round);
    }
    // Guesses from earlier rounds, for the running score.
    const past = await Promise.all(
      Array.from({ length: Math.max(0, meta.round - 1) }, async (_, i) => {
        const r = (await s.get(roundKey(g!, i + 1), { type: "json" })) as Round | null;
        return r?.votes ?? {};
      }),
    );
    return json({
      players: await loadPlayers(g!), round: meta.round, current: round, subs, past,
      settings: meta.settings ?? DEFAULTS, ended: !!meta.ended,
    });
  }

  // ---------- players ----------
  if (action === "join" && req.method === "POST") {
    const meta = await getMeta(body.g);
    if (!meta) return fail("That game link isn't valid", 404);
    const name = clean(body.name, 40);
    if (!name) return fail("Enter your name");
    const existing = await s.list({ prefix: playerPrefix(body.g) });
    if (existing.blobs.length >= 60) return fail("This game is full");
    const p: Player = { id: hex(4), name, secret: hex(8), at: Date.now() };
    await s.setJSON(playerPrefix(body.g) + p.id, p);
    return json({ t: p.id + p.secret });
  }

  if (action === "play" || action === "submit") {
    const g = action === "play" ? url.searchParams.get("g") : body.g;
    const t = String((action === "play" ? url.searchParams.get("t") : body.t) ?? "");
    const meta = await getMeta(g);
    if (!meta || !/^[0-9a-f]{24}$/.test(t)) return fail("Sign in again", 404);
    const me = (await s.get(playerPrefix(g) + t.slice(0, 8), { type: "json" })) as Player | null;
    if (!me || me.secret !== t.slice(8)) return fail("Sign in again", 404);
    const round = meta.round
      ? ((await s.get(roundKey(g, meta.round), { type: "json" })) as Round | null)
      : null;
    const live = !!round?.released;
    const myKey = subPrefix(g, meta.round) + me.id;

    if (action === "play" && req.method === "GET") {
      const mine = live ? ((await s.get(myKey, { type: "json" })) as { text: string } | null) : null;
      return json({
        ended: !!meta.ended,
        name: me.name,
        round: live ? meta.round : 0,
        word: live ? round!.word : null,
        closed: live && !!round!.order,
        mine: mine?.text ?? null,
      });
    }
    if (action === "submit" && req.method === "POST") {
      if (!live) return fail("No word yet");
      if (Number(body.round) !== meta.round) return fail("That round is over. A new word is coming.");
      if (round!.order) return fail("The game master already closed this round.");
      const text = clean(body.text, 500);
      if (!text) return fail("Write a definition first");
      await s.setJSON(myKey, { text, at: Date.now() });
      return json({ ok: true });
    }
  }

  return fail("Not found", 404);
};

export const config: Config = { path: "/api/:action" };
