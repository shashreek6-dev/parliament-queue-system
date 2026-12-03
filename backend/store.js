// Firestore data layer for the Parliament Queue System.
// Collections: permanent_members, speaker_logs, speaker_stats, head_masters, meta
export const COL = { members: 'permanent_members', logs: 'speaker_logs', stats: 'speaker_stats', heads: 'head_masters', meta: 'meta' };
export const enc = (s) => encodeURIComponent(String(s ?? '').trim());
export const norm = (s) => String(s ?? '').trim().toLowerCase();

// Current date and time in Nepal (UTC+05:45), formatted like the old MySQL columns
export const nepalNow = (date = new Date()) => {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kathmandu', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
    }).formatToParts(date);
    const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
    const d = `${p.year}-${p.month}-${p.day}`;
    return { date: d, datetime: `${d} ${p.hour}:${p.minute}:${p.second}` };
};

export function createStore(db, FieldValue) {
    const MEMBERS_TTL = 60 * 1000;
    const STATS_TTL = 30 * 1000;
    let membersCache = null, membersAt = 0;
    let statsCache = null, statsAt = 0;

    const pub = ({ _docId, ...rest }) => rest;
    const dropMembersCache = () => { membersCache = null; };

    const loadMembers = async (force = false) => {
        if (!force && membersCache && Date.now() - membersAt < MEMBERS_TTL) return membersCache;
        const snap = await db.collection(COL.members).get();
        const list = snap.docs.map((d) => ({ ...d.data(), _docId: d.id }));
        list.sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
        membersCache = list;
        membersAt = Date.now();
        return list;
    };

    const commitInChunks = async (items, apply, size = 400) => {
        for (let i = 0; i < items.length; i += size) {
            const batch = db.batch();
            items.slice(i, i + size).forEach((it) => apply(batch, it));
            await batch.commit();
        }
    };

    // Reserve a block of numeric member ids (the old MySQL AUTO_INCREMENT id)
    const reserveIds = (count, floor) => {
        const ref = db.collection(COL.meta).doc('counters');
        return db.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            const cur = (snap.exists && Number(snap.data().members)) || 0;
            const start = Math.max(cur, floor) + 1;
            tx.set(ref, { members: start + count - 1 }, { merge: true });
            return start;
        });
    };

    const getMembers = async (query) => {
        const list = await loadMembers();
        const q = norm(query);
        const out = q ? list.filter((m) => [m.unique_id, m.name, m.name_ne].some((v) => norm(v).includes(q))) : list;
        return out.map(pub);
    };

    const findMember = async (uniqueId) => {
        const m = (await loadMembers()).find((x) => norm(x.unique_id) === norm(uniqueId));
        return m ? pub(m) : null;
    };

    // Add members, or update them when the unique id already exists (case-insensitive)
    const upsertMembers = async (items) => {
        const byKey = new Map();
        for (const it of items) byKey.set(norm(it.unique_id), it);
        const unique = [...byKey.values()];
        if (!unique.length) return 0;
        const existing = await loadMembers(true);
        const exMap = new Map(existing.map((m) => [norm(m.unique_id), m]));
        const fresh = unique.filter((it) => !exMap.has(norm(it.unique_id)));
        const floor = existing.reduce((mx, m) => Math.max(mx, Number(m.id) || 0), 0);
        let nextId = fresh.length ? await reserveIds(fresh.length, floor) : 0;
        const writes = unique.map((it) => {
            const fields = {
                name: it.name, name_ne: it.name_ne ?? null,
                position: it.position, position_ne: it.position_ne ?? null,
                topic: it.topic ?? null, topic_ne: it.topic_ne ?? null
            };
            const ex = exMap.get(norm(it.unique_id));
            if (ex) return { ref: db.collection(COL.members).doc(ex._docId), data: fields };
            const uid = String(it.unique_id).trim();
            return { ref: db.collection(COL.members).doc(enc(uid)), data: { id: nextId++, unique_id: uid, ...fields } };
        });
        await commitInChunks(writes, (b, w) => b.set(w.ref, w.data, { merge: true }));
        dropMembersCache();
        return unique.length;
    };

    // Edit a member found by numeric id or unique id. The unique id itself may change.
    const updateMember = async (param, f) => {
        const members = await loadMembers(true);
        const p = String(param).trim(), np = norm(param), nf = norm(f.unique_id);
        const target = members.find((m) => String(m.id) === p || norm(m.unique_id) === np || norm(m.unique_id) === nf);
        if (!target) return { matched: false };
        const newUid = String(f.unique_id).trim();
        const clash = members.find((m) => m._docId !== target._docId && norm(m.unique_id) === norm(newUid));
        if (clash) return { matched: true, conflict: true };
        const fields = {
            unique_id: newUid, name: f.name, name_ne: f.name_ne ?? null,
            position: f.position, position_ne: f.position_ne ?? null,
            topic: f.topic ?? null, topic_ne: f.topic_ne ?? null
        };
        const newDocId = enc(newUid);
        const batch = db.batch();
        if (newDocId === target._docId) {
            batch.set(db.collection(COL.members).doc(target._docId), fields, { merge: true });
        } else {
            batch.set(db.collection(COL.members).doc(newDocId), { ...pub(target), ...fields });
            batch.delete(db.collection(COL.members).doc(target._docId));
        }
        await batch.commit();
        dropMembersCache();
        return { matched: true };
    };

    const deleteMember = async (param) => {
        const members = await loadMembers(true);
        const p = String(param).trim(), np = norm(param);
        const targets = members.filter((m) => String(m.id) === p || norm(m.unique_id) === np);
        await commitInChunks(targets, (b, m) => b.delete(db.collection(COL.members).doc(m._docId)));
        dropMembersCache();
        return targets.length;
    };

    // Staff change a topic: update every member that matches the id or the name
    const updateTopics = async ({ uniqueId, name, topic, topic_ne }) => {
        const members = await loadMembers(true);
        const nu = norm(uniqueId), nn = norm(name);
        const targets = members.filter((m) => (nu && norm(m.unique_id) === nu) || (nn && norm(m.name) === nn));
        await commitInChunks(targets, (b, m) => b.set(db.collection(COL.members).doc(m._docId), { topic, topic_ne }, { merge: true }));
        dropMembersCache();
        return targets.length;
    };

    // Save one finished speech and update the per-day totals used by Speaker Records
    const logSpeech = async ({ name, position, seconds }) => {
        const { date, datetime } = nepalNow();
        const batch = db.batch();
        batch.set(db.collection(COL.logs).doc(), { name, position, duration_seconds: seconds, created_at: datetime, session_date: date });
        const statId = `${date}_${enc(name)}_${enc(position)}`;
        batch.set(db.collection(COL.stats).doc(statId), {
            name, position, session_date: date, last_spoken_at: datetime,
            total_seconds: FieldValue.increment(seconds), session_count: FieldValue.increment(1)
        }, { merge: true });
        await batch.commit();
        statsCache = null;
    };

    const getStats = async () => {
        if (statsCache && Date.now() - statsAt < STATS_TTL) return statsCache;
        const snap = await db.collection(COL.stats).get();
        const rows = snap.docs.map((d) => d.data()).map((s) => ({
            name: s.name, position: s.position,
            total_seconds: Number(s.total_seconds) || 0, session_count: Number(s.session_count) || 0,
            last_spoken_at: s.last_spoken_at, session_date: s.session_date
        }));
        rows.sort((a, b) => String(b.last_spoken_at).localeCompare(String(a.last_spoken_at)));
        statsCache = rows;
        statsAt = Date.now();
        return rows;
    };

    const getHead = async (username) => {
        const snap = await db.collection(COL.heads).doc(enc(norm(username))).get();
        return snap.exists ? snap.data() : null;
    };
    const setHead = (username, passwordHash) =>
        db.collection(COL.heads).doc(enc(norm(username))).set({ username: String(username).trim(), password_hash: passwordHash });

    const ping = async () => { await db.collection(COL.meta).doc('counters').get(); return true; };

    return { getMembers, findMember, upsertMembers, updateMember, deleteMember, updateTopics, logSpeech, getStats, getHead, setHead, ping };
}