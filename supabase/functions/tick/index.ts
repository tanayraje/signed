// Runs every minute (see supabase/cron.sql).
// 1. Tells the story of each flight: takeoff, halfway (long flights), and landing (to the friend, and to the sender).
//    Notifications only tease what happened; the app shows the details.
// 2. Rings the 11:11 wish alarm for friends who both turned it on.
// 3. Files new logbook stamps (achievements), seal patina and owl rank changes, and tells people about them.
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';
import webpush from 'npm:web-push@3.6.7';
import { makeWhere, type WhereData } from '../_shared/where.ts';
import { RULES, patinaStage, rankIndex, type Stats } from '../_shared/stamp-rules.ts';

const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

async function secret(key: string): Promise<string | null> {
  const { data } = await supabase.rpc('get_app_secret', { k: key });
  return (data as string | null) ?? null;
}

// Push keys live in the database. The first run makes a pair, so nobody has to copy keys around.
let pushReady: Promise<void> | null = null;
function setupPush() {
  pushReady ??= (async () => {
    let pub = Deno.env.get('VAPID_PUBLIC_KEY') ?? (await secret('vapid_public'));
    let priv = Deno.env.get('VAPID_PRIVATE_KEY') ?? (await secret('vapid_private'));
    if (!pub || !priv) {
      const keys = webpush.generateVAPIDKeys();
      pub = keys.publicKey; priv = keys.privateKey;
      await supabase.rpc('set_app_secret', { k: 'vapid_public', v: pub });
      await supabase.rpc('set_app_secret', { k: 'vapid_private', v: priv });
    }
    webpush.setVapidDetails(Deno.env.get('VAPID_SUBJECT') ?? 'mailto:hello@signed.app', pub, priv);
  })();
  return pushReady;
}

type Profile = { id: string; name: string; owl_name: string; tz: string };

async function push(userId: string, payload: Record<string, unknown>) {
  const { data: subs } = await supabase.from('push_subscriptions').select('*').eq('user_id', userId);
  const out: { status: number; body?: string }[] = [];
  for (const s of subs ?? []) {
    try {
      const r = await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), { TTL: 86400, urgency: 'high' });
      out.push({ status: r.statusCode });
    } catch (e) {
      const err = e as { statusCode?: number; body?: string; message?: string };
      const code = err.statusCode ?? 0;
      console.error('push failed', code, err.body ?? err.message);
      out.push({ status: code, body: String(err.body ?? err.message ?? '') });
      if (code === 404 || code === 410) await supabase.from('push_subscriptions').delete().eq('id', s.id);
    }
  }
  return out;
}

function localParts(tz: string, d = new Date()) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', year: 'numeric', month: '2-digit', day: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday);
  return { day, hour: Number(p.hour), minute: Number(p.minute), date: `${p.year}-${p.month}-${p.day}` };
}

// Where an owl is, in words. The map data is served by the app; if it can't be fetched, pushes just skip the place.
const APP_URL = Deno.env.get('APP_URL') ?? 'https://signed-mail.vercel.app';
let mapReady: Promise<ReturnType<typeof makeWhere> | null> | null = null;
function loadMap() {
  mapReady ??= fetch(`${APP_URL}/where-data.json`)
    .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
    .then((d: WhereData) => makeWhere(d))
    .catch((e) => { console.error('where-data', e); mapReady = null; return null; });
  return mapReady;
}

type Flight = { id: string; sender: string; recipient: string; kind: string; sent_at: string; arrive_at: string;
  from_lat: number | null; from_lon: number | null; to_lat: number | null; to_lon: number | null; from_place: string | null };

async function people(ids: string[]) {
  const { data } = await supabase.from('profiles').select('id, name, owl_name, tz').in('id', [...new Set(ids)]);
  return new Map((data ?? []).map((p: Profile) => [p.id, p]));
}
const what = (kind: string) => (kind === 'bundle' ? 'a bundle of scraps' : 'a letter');
// Phones add "from Signed" next to a notification, so every title and body is a finished sentence.

// 1. Takeoff: the owl has just left
async function takeoffs() {
  const { data } = await supabase.from('letters')
    .select('id, sender, recipient, kind, sent_at, arrive_at, from_lat, from_lon, to_lat, to_lon, from_place')
    .eq('told_takeoff', false).gt('arrive_at', new Date().toISOString()).limit(200);
  if (!data?.length) return 0;
  const byId = await people(data.flatMap((l: Flight) => [l.sender, l.recipient]));
  for (const l of data as Flight[]) {
    const from = byId.get(l.sender);
    await push(l.recipient, {
      title: `${from?.name || 'A friend'} sent you ${what(l.kind)}! 🪶`,
      body: `${from?.owl_name || 'An owl'} is on the way.`,
      url: `/#/map/${l.sender}`,
      tag: `flight-${l.id}`
    });
    await supabase.from('letters').update({ told_takeoff: true }).eq('id', l.id);
  }
  return data.length;
}

// 2. Halfway, on long flights: where the owl is now
async function midways() {
  const now = Date.now();
  const { data } = await supabase.from('letters')
    .select('id, sender, recipient, kind, sent_at, arrive_at, from_lat, from_lon, to_lat, to_lon, from_place')
    .eq('told_takeoff', true).eq('told_midway', false).gt('arrive_at', new Date(now).toISOString()).limit(200);
  const due = (data ?? [] as Flight[]).filter((l: Flight) => {
    const a = new Date(l.sent_at).getTime(), b = new Date(l.arrive_at).getTime();
    return b - a >= 90 * 60000 && now >= a + (b - a) / 2;
  });
  if (!due.length) return 0;
  const byId = await people(due.flatMap((l: Flight) => [l.sender, l.recipient]));
  for (const l of due as Flight[]) {
    const from = byId.get(l.sender), owl = from?.owl_name || 'The owl';
    await push(l.recipient, {
      title: `${owl} is halfway to you!`,
      body: 'Peek at the map.',
      url: `/#/map/${l.sender}`,
      tag: `flight-${l.id}`
    });
    await supabase.from('letters').update({ told_midway: true }).eq('id', l.id);
  }
  return due.length;
}

// 3. Landing: the letter is waiting for the friend, and the sender hears their owl made it
async function deliver() {
  const { data: landed } = await supabase
    .from('letters').select('id, sender, recipient, kind, to_place')
    .eq('notified', false).lte('arrive_at', new Date().toISOString()).limit(200);
  if (!landed?.length) return 0;
  const byId = await people(landed.flatMap((l) => [l.sender, l.recipient]));
  for (const l of landed) {
    const from = byId.get(l.sender);
    const { count } = await supabase.from('letters').select('id', { count: 'exact', head: true })
      .eq('recipient', l.recipient).is('opened_at', null).lte('arrive_at', new Date().toISOString());
    await push(l.recipient, {
      badge: count ?? 1,
      title: `${from?.name ? `${from.name}’s` : 'A'} ${l.kind === 'bundle' ? 'bundle' : 'letter'} is here! ✉️`,
      body: 'Come read it.',
      url: `/#/friend/${l.sender}`,
      tag: `flight-${l.id}`
    });
    const to = byId.get(l.recipient);
    await push(l.sender, {
      title: `${from?.owl_name || 'Your owl'} delivered your ${l.kind === 'bundle' ? 'bundle' : 'letter'} to ${to?.name || 'your friend'}! 🪶`,
      body: 'Landed safely.',
      url: `/#/friend/${l.recipient}`,
      tag: `delivered-${l.id}`
    });
    await supabase.from('letters').update({ notified: true, told_takeoff: true, told_midway: true }).eq('id', l.id);
  }
  return landed.length;
}

// 4. Sea crossings, for the owl achievement: did the straight path between the two places cross open sea?
function crossesSea(isLand: (lat: number, lon: number) => boolean, a: [number, number], b: [number, number]) {
  const r = Math.PI / 180;
  const [p1, l1, p2, l2] = [a[0] * r, a[1] * r, b[0] * r, b[1] * r];
  const d = 2 * Math.asin(Math.sqrt(Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((l2 - l1) / 2) ** 2));
  if (d < 1e-6) return false;
  const steps = Math.max(8, Math.ceil((d * 6371) / 25));   // a look every ~25 km
  let run = 0;
  for (let i = 1; i < steps; i++) {
    const f = i / steps, A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
    const x = A * Math.cos(p1) * Math.cos(l1) + B * Math.cos(p2) * Math.cos(l2);
    const y = A * Math.cos(p1) * Math.sin(l1) + B * Math.cos(p2) * Math.sin(l2);
    const z = A * Math.sin(p1) + B * Math.sin(p2);
    const lat = Math.atan2(z, Math.sqrt(x * x + y * y)) / r, lon = Math.atan2(y, x) / r;
    run = isLand(lat, lon) ? 0 : run + 1;
    if (run >= 4) return true;                              // ~100 km of water in a row, not just a river or bay
  }
  return false;
}

async function seaCrossings() {
  const { data } = await supabase.from('letters').select('id, from_lat, from_lon, to_lat, to_lon')
    .is('over_sea', null).not('from_lat', 'is', null).not('to_lat', 'is', null).limit(300);
  if (!data?.length) return 0;
  const map = await loadMap();
  if (!map) return 0;
  for (const l of data) {
    const sea = crossesSea(map.isLand, [l.from_lat, l.from_lon], [l.to_lat, l.to_lon]);
    await supabase.from('letters').update({ over_sea: sea }).eq('id', l.id);
  }
  return data.length;
}

// 5. Logbook stamps. Anyone who sent or got a letter lately (or hasn't been filed yet) is checked against the rules.
// The first check files what they already had, quietly, dated from their letters; after that each new stamp,
// patina stage and owl rank gets a notification that opens the logbook, where it is stamped in front of them.
type Sent = { sent_at: string; distance_km: number | null; enchanted: boolean | null; audio_path: string | null; to_place: string | null; over_sea: boolean | null };

function datesFromLetters(sent: Sent[]): Record<string, string> {
  const at = (i: number) => sent[i]?.sent_at;
  const nth = (pred: (l: Sent) => boolean, n: number) => { let c = 0; for (const l of sent) { if (pred(l) && ++c === n) return l.sent_at; } return undefined; };
  const kmAt = (target: number) => { let t = 0; for (const l of sent) { t += l.distance_km ?? 0; if (t >= target) return l.sent_at; } return undefined; };
  const cityAt = (n: number) => { const seen = new Set<string>(); for (const l of sent) { const c = l.to_place?.toLowerCase(); if (c) { seen.add(c); if (seen.size === n) return l.sent_at; } } return undefined; };
  const out: Record<string, string | undefined> = {
    first: at(0), busy_beak: at(14), full_bag: at(39), rain_shine: at(79), old_hand: at(149),
    long_haul: kmAt(20000), first_1000: kmAt(2500), cross_country: kmAt(25000), jet_stream: kmAt(50000), wayfarer: kmAt(80000), true_north: kmAt(120000),
    enchanted: nth((l) => !!l.enchanted || !!l.audio_path, 1), explorer: cityAt(5),
    sea: nth((l) => !!l.over_sea, 3), far_flight: nth((l) => (l.distance_km ?? 0) > 5000, 3),
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v)) as Record<string, string>;
}

async function stampCheck() {
  const since = new Date(Date.now() - 30 * 60000).toISOString();
  const [{ data: recent }, { data: states, error: stateErr }, { data: everyone }] = await Promise.all([
    supabase.from('letters').select('sender, recipient').gt('sent_at', since).limit(500),
    supabase.from('stamp_state').select('user_id, ready, log_ready, patina_told, rank_told'),
    supabase.from('profiles').select('id').eq('onboarded', true).limit(1000),
  ]);
  if (stateErr) { console.error('stamp_state', stateErr.message); return -1; }
  const stateOf = new Map((states ?? []).map((s) => [s.user_id as string, s]));
  const due = new Set<string>((recent ?? []).flatMap((l) => [l.sender as string, l.recipient as string]));
  for (const p of everyone ?? []) { const st = stateOf.get(p.id); if ((!st?.ready || !st?.log_ready) && due.size < 60) due.add(p.id); }
  if (!due.size) return 0;
  const byId = await people([...due]);
  let told = 0;
  for (const uid of due) {
    const { data: stats, error } = await supabase.rpc('seal_stats_raw', { target: uid });
    if (error) { console.error('seal_stats_raw', error.message); continue; }
    if (!stats) continue;
    const s = stats as Stats;
    const st = stateOf.get(uid);
    const owl = byId.get(uid)?.owl_name || 'Your owl';
    const now = new Date().toISOString();

    // Logbook stamps
    const { data: rows, error: rowErr } = await supabase.from('log_stamps').select('achievement').eq('user_id', uid);
    if (rowErr) { console.error('log_stamps', rowErr.message); continue; }
    const have = new Set((rows ?? []).map((r) => r.achievement as string));
    const fresh = RULES.filter((r) => r.done(s) && !have.has(r.id));
    if (!st?.log_ready) {
      // First look: file what they already had, quietly, dated from their letters.
      if (fresh.length) {
        const { data: sent } = await supabase.from('letters').select('sent_at, distance_km, enchanted, audio_path, to_place, over_sea')
          .eq('sender', uid).order('sent_at', { ascending: true }).limit(5000);
        const dated = datesFromLetters((sent ?? []) as Sent[]);
        const last = (sent ?? []).at(-1)?.sent_at as string | undefined;
        await supabase.from('log_stamps').upsert(fresh.map((r) => ({ user_id: uid, achievement: r.id, earned_at: dated[r.id] ?? last ?? now, seen_at: now, notified: true })), { onConflict: 'user_id,achievement', ignoreDuplicates: true });
      }
    } else if (fresh.length) {
      await supabase.from('log_stamps').upsert(fresh.map((r) => ({ user_id: uid, achievement: r.id, notified: true })), { onConflict: 'user_id,achievement', ignoreDuplicates: true });
      await push(uid, { title: fresh.length === 1 ? 'Ka-chunk! A new stamp for your log.' : `Ka-chunk! ${fresh.length} new stamps for your log.`, body: 'Come watch it get stamped.'.replace('it', fresh.length === 1 ? 'it' : 'them'), url: '/#/logbook', tag: 'stamp' });
      told++;
    }

    // Seal patina and owl rank
    const patina = patinaStage(s.sealed, s.seal_since), rank = rankIndex(Math.round(s.km ?? 0));
    const upd: Record<string, number | string | boolean> = {};
    if (st?.ready) {
      if (patina > (st.patina_told ?? patina)) {
        await push(uid, { title: 'Your seal has changed! ✨', body: 'Come see how it looks now.', url: '/#/logbook', tag: 'patina' });
        told++;
      }
      if (rank > (st.rank_told ?? rank)) {
        await push(uid, { title: `${owl} just got promoted! 🪶`, body: `Come see ${owl}’s new perch.`, url: '/#/logbook', tag: 'rank' });
        told++;
      }
    }
    if (!st?.ready) upd.ready = true;
    if (!st?.log_ready) upd.log_ready = true;
    if (patina !== st?.patina_told) upd.patina_told = patina;
    if (rank !== st?.rank_told) upd.rank_told = rank;
    if (Object.keys(upd).length) await supabase.from('stamp_state').upsert({ user_id: uid, ...upd, updated_at: now });
  }
  return told;
}

async function wishAlarm() {
  const { data: rows } = await supabase.from('friend_settings').select('owner, friend').eq('wish_1111', true);
  if (!rows?.length) return 0;
  const mutual = rows.filter((r) => rows.some((o) => o.owner === r.friend && o.friend === r.owner));
  const ids = [...new Set(mutual.flatMap((r) => [r.owner, r.friend]))];
  const { data: people } = await supabase.from('profiles').select('id, name, owl_name, tz').in('id', ids);
  const byId = new Map((people ?? []).map((p: Profile) => [p.id, p]));
  const ringing = new Map<string, string[]>();
  for (const r of mutual) {
    const me = byId.get(r.owner);
    if (!me) continue;
    const t = localParts(me.tz);
    if (t.minute !== 11 || (t.hour !== 11 && t.hour !== 23)) continue;
    ringing.set(r.owner, [...(ringing.get(r.owner) ?? []), byId.get(r.friend)?.name ?? 'a friend']);
  }
  for (const [userId, names] of ringing) {
    await push(userId, { title: 'It’s 11:11! ✨', body: `Make a wish with ${names.join(' and ')}.`, url: '/#/wish', tag: 'wish-1111' });
  }
  return ringing.size;
}

/** A fresh 11:11 request asks the friend to join; joining someone's request tells them. */
async function wishRequests() {
  const { data: rows } = await supabase.from('friend_settings').select('owner, friend, wish_1111, wish_told').eq('wish_1111', true);
  const fresh = (rows ?? []).filter((r) => !r.wish_told);
  if (!fresh.length) return 0;
  const ids = [...new Set(fresh.flatMap((r) => [r.owner, r.friend]))];
  const { data: ppl } = await supabase.from('profiles').select('id, name').in('id', ids);
  const name = (id: string) => (ppl ?? []).find((p: { id: string; name: string }) => p.id === id)?.name || 'A friend';
  for (const r of fresh) {
    const joined = (rows ?? []).some((o) => o.owner === r.friend && o.friend === r.owner);
    await push(r.friend, joined
      ? { title: `${name(r.owner)} said yes to 11:11! ✨`, body: 'Your wish alarms are set.', url: `/#/friend/${r.owner}`, tag: `wish-ask-${r.owner}` }
      : { title: `${name(r.owner)} wants to wish with you at 11:11! ✨`, body: 'Tap to answer.', url: `/#/wish-ask/${r.owner}`, tag: `wish-ask-${r.owner}` });
    await supabase.from('friend_settings').update({ wish_told: true }).eq('owner', r.owner).eq('friend', r.friend);
  }
  return fresh.length;
}

// Read receipts: only Tanay hears when one of his letters has been opened. Nobody else gets them.
const READ_RECEIPTS_FOR = '634c3a0c-0639-4762-9479-ecf1a8b6f74f';
async function readReceipts() {
  const { data } = await supabase.from('letters').select('id, sender, recipient, kind')
    .eq('sender', READ_RECEIPTS_FOR).eq('told_read', false).not('opened_at', 'is', null).limit(200);
  if (!data?.length) return 0;
  const byId = await people(data.flatMap((l) => [l.sender, l.recipient]));
  for (const l of data) {
    const to = byId.get(l.recipient)?.name || 'Your friend';
    await push(l.sender, { title: `${to} opened your ${l.kind === 'bundle' ? 'bundle' : 'letter'}! 💌`, body: 'It’s been read.', url: `/#/friend/${l.recipient}`, tag: `read-${l.id}` });
    await supabase.from('letters').update({ told_read: true }).eq('id', l.id);
  }
  return data.length;
}

Deno.serve(async (req) => {
  const auth = req.headers.get('Authorization') ?? '';
  const tick = Deno.env.get('TICK_SECRET') ?? (await secret('tick'));
  if (!tick || auth !== `Bearer ${tick}`) return new Response('Not allowed', { status: 401 });
  await setupPush();
  const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  if (body?.test) return Response.json(await push(body.test, { title: 'Notifications are on!', body: 'You’ll hear when owls fly.', url: '/#/wall', tag: 'test' }));
  const [took, mid, delivered, wished, seas, asked] = await Promise.all([takeoffs(), midways(), deliver(), wishAlarm(), seaCrossings(), wishRequests()]);
  const stamped = await stampCheck().catch((e) => { console.error('stamps', e); return -1; });
  return Response.json({ took, mid, delivered, wished, seas, asked, stamped, read: await readReceipts().catch((e) => { console.error('read', e); return -1; }) });
});
