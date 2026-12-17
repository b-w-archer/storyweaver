/* =====================================================================
   StoryWeaver connector for Claude (MCP server on a Cloudflare Worker)

   Lets Claude read StoryWeaver stories, see who wrote what, leave
   feedback notes, and create/edit/delete stories, passages and groups
   and change every Teacher-panel setting.

   Secrets (Cloudflare → Worker → Settings → Variables and Secrets):
     CONNECTOR_TOKEN   long random string; the connector URL is
                       https://<worker>.workers.dev/mcp/<CONNECTOR_TOKEN>
     FIREBASE_SECRET   Firebase Realtime Database secret
                       (Firebase console → Project settings → Service accounts → Database secrets)
   Plain variable:
     DATABASE_URL      https://storyweaver-burgbreite-default-rtdb.europe-west1.firebasedatabase.app
   ===================================================================== */

const SERVER = { name: "storyweaver", version: "1.0.0" };
const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const TEACHER_GROUP = "_teacher";

/* ---------------------------- Firebase REST ---------------------------- */
function fb(env) {
  const base = (env.DATABASE_URL || "").replace(/\/+$/, "");
  const url = (path, q = "") => `${base}/${path.replace(/^\/+/, "")}.json?auth=${encodeURIComponent(env.FIREBASE_SECRET)}${q}`;
  const call = async (method, path, body, q) => {
    const r = await fetch(url(path, q), { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!r.ok) throw new Error(`Database ${method} ${path} failed (${r.status}): ${(await r.text()).slice(0, 200)}`);
    return r.json();
  };
  return {
    get: (p, q) => call("GET", p, undefined, q),
    put: (p, v) => call("PUT", p, v),
    patch: (p, v) => call("PATCH", p, v),
    del: (p) => call("DELETE", p),
  };
}

/* ------------------------------ helpers ------------------------------ */
const LINK_RE = /\[\[(.+?)\]\]/g;
const IMG_RE = /\{\{img:([\w-]+)\}\}/g;
function parseLink(inner) {
  let i = inner.lastIndexOf("->");
  if (i >= 0) return { label: inner.slice(0, i), target: inner.slice(i + 2).trim() };
  i = inner.indexOf("<-");
  if (i >= 0) return { label: inner.slice(i + 2), target: inner.slice(0, i).trim() };
  i = inner.lastIndexOf("|");
  if (i >= 0) return { label: inner.slice(0, i), target: inner.slice(i + 1).trim() };
  return { label: inner, target: inner.trim() };
}
const linksOf = (t) => [...(t || "").matchAll(LINK_RE)].map((m) => parseLink(m[1]));
const proseOf = (t) => (t || "").replace(LINK_RE, "").replace(IMG_RE, "[picture]").replace(/\n{3,}/g, "\n\n").trim();
const words = (t) => ((t || "").replace(LINK_RE, (m, i) => " " + parseLink(i).label + " ").replace(IMG_RE, " ").match(/[A-Za-zÀ-ÿ0-9'’-]+/g) || []).length;
const fid = () => "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();

async function storyIndex(db) {
  const ids = Object.keys((await db.get("stories", "&shallow=true")) || {});
  const metas = await Promise.all(ids.map((id) => db.get(`stories/${id}/meta`).then((m) => [id, m || {}])));
  return metas;
}
async function resolveStory(db, ref) {
  if (!ref) throw new Error("Say which story (its title or id). Use list_stories to see them.");
  const all = await storyIndex(db);
  const exact = all.find(([id, m]) => id === ref || norm(m.title) === norm(ref));
  if (exact) return exact[0];
  const part = all.filter(([, m]) => norm(m.title).includes(norm(ref)));
  if (part.length === 1) return part[0][0];
  if (part.length > 1) throw new Error(`"${ref}" matches several stories: ${part.map(([, m]) => m.title).join("; ")}. Be more specific.`);
  throw new Error(`No story called "${ref}". Stories: ${all.map(([, m]) => m.title).join("; ") || "(none)"}`);
}
async function loadStory(db, id) {
  const [meta, groups, passages, feedback] = await Promise.all(
    ["meta", "groups", "passages", "feedback"].map((k) => db.get(`stories/${id}/${k}`))
  );
  return { id, meta: meta || {}, groups: groups || {}, passages: passages || {}, feedback: feedback || {} };
}
const gName = (s, g) => (g === TEACHER_GROUP ? "Teacher" : s.groups[g]?.name || "?");
function findGroup(s, ref) {
  if (!ref) return null;
  if (norm(ref) === "teacher") return TEACHER_GROUP;
  const e = Object.entries(s.groups).find(([g, v]) => g === ref || norm(v.name) === norm(ref));
  if (e) return e[0];
  const p = Object.entries(s.groups).filter(([, v]) => norm(v.name).includes(norm(ref)));
  if (p.length === 1) return p[0][0];
  throw new Error(`No single group matches "${ref}". Groups: ${Object.values(s.groups).map((v) => v.name).join(", ")}`);
}
function findPassage(s, ref) {
  if (s.passages[ref]) return ref;
  const e = Object.entries(s.passages).filter(([, p]) => norm(p.title) === norm(ref));
  if (e.length === 1) return e[0][0];
  throw new Error(`No passage called "${ref}" in this story.`);
}
/* Passages in reading order: breadth-first from the start, then any unreachable ones */
function readingOrder(s) {
  const byTitle = {};
  for (const [id, p] of Object.entries(s.passages)) byTitle[p.title] = id;
  const order = [], seen = new Set();
  const q = s.meta.start && s.passages[s.meta.start] ? [s.meta.start] : [];
  while (q.length) {
    const id = q.shift();
    if (seen.has(id)) continue;
    seen.add(id); order.push(id);
    for (const l of linksOf(s.passages[id].text)) if (byTitle[l.target] && !seen.has(byTitle[l.target])) q.push(byTitle[l.target]);
  }
  const unreachable = Object.keys(s.passages).filter((id) => !seen.has(id)).sort((a, b) => (s.passages[a].title || "").localeCompare(s.passages[b].title || ""));
  return { order, unreachable, byTitle };
}
const COLORS = ["#2f5d8a", "#c2410c", "#15803d", "#7e22ce", "#be185d", "#0e7490", "#a16207", "#4d7c0f", "#b91c1c", "#4338ca"];
const WORDS = ["FOX", "OWL", "BEAR", "WOLF", "LYNX", "HAWK", "DEER", "SEAL", "CROW", "MOLE", "FROG", "CRAB", "DOVE", "GOAT", "LION", "PUMA", "YAK", "EEL", "BAT", "ELK"];
const newPid = () => "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
async function codesFor(db, storyId) {
  return Object.entries((await db.get("codes")) || {}).filter(([, c]) => c && c.story === storyId);
}
async function genCode(db) {
  const all = (await db.get("codes", "&shallow=true")) || {};
  for (let i = 0; i < 80; i++) { const c = WORDS[Math.floor(Math.random() * WORDS.length)] + (2 + Math.floor(Math.random() * 8)); if (!all[c]) return c; }
  return "G" + Math.random().toString(36).slice(2, 6).toUpperCase();
}
function checkTitle(t) {
  t = String(t || "").trim().replace(/\s+/g, " ");
  if (!t) throw new Error("A passage needs a title.");
  if (t.length > 80) throw new Error(`Title too long (max 80): "${t}"`);
  if (/[\[\]]|->|<-|\|/.test(t)) throw new Error(`Titles can't contain [ ] | -> or <- : "${t}"`);
  return t;
}
function checkText(t) {
  t = String(t ?? "");
  if (t.length > 8000) throw new Error("Passage text is too long (max 8000 characters).");
  return t;
}
function renameLinks(text, oldT, newT) {
  return (text || "").replace(LINK_RE, (full, inner) => {
    const l = parseLink(inner);
    if (l.target !== oldT) return full;
    let i = inner.lastIndexOf("->");
    if (i >= 0) return `[[${l.label}->${newT}]]`;
    if (inner.indexOf("<-") >= 0) return `[[${newT}<-${l.label}]]`;
    if (inner.lastIndexOf("|") >= 0) return `[[${l.label}|${newT}]]`;
    return `[[${newT}]]`;
  });
}
const lockedBy = (lock) => (lock && Date.now() - (lock.at || 0) < 45000 ? lock.name || "someone" : null);
/* Find a free spot on the map near (x, y), like the app does */
function freeSpot(taken, x, y) {
  const nx = x, ny = y; let tries = 0;
  while (taken.some((p) => Math.abs(p.x - x) < 180 && Math.abs(p.y - y) < 106) && tries < 60) { y += 120; tries++; if (tries % 5 === 0) { x += 200; y = ny; } }
  return { x, y };
}
const fbList = (s, pid) => Object.entries(s.feedback[pid] || {}).sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
const day = (t) => (t ? new Date(t).toISOString().slice(0, 10) : "");

/* ------------------------------- tools ------------------------------- */
const TOOLS = [
  {
    name: "list_stories",
    description: "List all StoryWeaver stories with their size, groups and whether students can currently write.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
    async run(db) {
      const all = await storyIndex(db);
      if (!all.length) return "No stories yet.";
      const rows = await Promise.all(all.map(async ([id, m]) => {
        const [ps, gs] = await Promise.all([db.get(`stories/${id}/passages`, "&shallow=true"), db.get(`stories/${id}/groups`)]);
        const gNames = Object.values(gs || {}).map((g) => g.name);
        return { created: m.created || 0, line: `- "${m.title || "Untitled"}" (id ${id}) · ${Object.keys(ps || {}).length} passages · groups: ${gNames.join(", ") || "none"} · writing ${m.open ? "OPEN" : "paused"}${m.created ? ` · created ${day(m.created)}` : ""}` };
      }));
      return rows.sort((a, b) => b.created - a.created).map((r) => r.line).join("\n");
    },
  },
  {
    name: "get_story",
    description: "Read a whole story (or one group's part of it) in reading order: every passage's text, its choices (link texts and where they go), who wrote it, word counts, and any feedback notes already on it. Also returns the teacher's feedback checklist and structural problems (broken links, empty passages, unreachable passages).",
    inputSchema: {
      type: "object",
      properties: {
        story: { type: "string", description: "Story title (or part of it) or id" },
        group: { type: "string", description: "Optional: only this group's passages (group name, e.g. 'Group 2', or 'Teacher')" },
      },
      required: ["story"],
    },
    annotations: { readOnlyHint: true },
    async run(db, a) {
      const s = await loadStory(db, await resolveStory(db, a.story));
      const onlyG = findGroup(s, a.group);
      const { order, unreachable, byTitle } = readingOrder(s);
      const out = [];
      out.push(`# ${s.meta.title || "Untitled"} (id ${s.id})`);
      out.push(`Writing: ${s.meta.open ? "open" : "paused"} · Start passage: ${s.passages[s.meta.start]?.title || "(not set)"} · Students see feedback: ${s.meta.feedback === false ? "no" : "yes"}`);
      const codes = await codesFor(db, s.id);
      out.push(`Groups: ${Object.entries(s.groups).map(([g, v]) => `${v.name} (code ${codes.filter((c) => c[1].group === g).map((c) => c[0]).join("/") || "none"})`).join(", ") || "none"}`);
      out.push(`Settings: tts=${s.meta.tts === true} · student pictures=${s.meta.images !== false} · "Check my writing"=${s.meta.grammar === true}`);
      out.push(`\n## Teacher's checklist\n${s.meta.criteria ? s.meta.criteria : "(none set – the teacher can add one in the Teacher panel, or with set_checklist)"}`);
      const issues = [];
      const show = (id, unreach) => {
        const p = s.passages[id];
        if (onlyG && p.group !== onlyG) return;
        const ls = linksOf(p.text);
        const contrib = Object.values(p.contrib || {}).sort((x, y) => (y.w || 0) - (x.w || 0)).map((c) => `${c.name} +${c.w || 0} words`).join(", ");
        out.push(`\n### "${p.title}" [id ${id}]${unreach ? " (UNREACHABLE – no choice leads here)" : ""}`);
        out.push(`Group: ${gName(s, p.group)} · created by ${p.by || "?"} · ${words(p.text)} words${contrib ? ` · writers: ${contrib}` : ""} · map position x=${p.x}, y=${p.y}`);
        out.push(proseOf(p.text) || "(empty)");
        if (ls.length) out.push("Choices:\n" + ls.map((l) => `  → "${l.label}" ⇒ ${l.target}${byTitle[l.target] ? "" : " (BROKEN: no such passage)"}`).join("\n"));
        else out.push("Choices: none (this is an ending)");
        const f = fbList(s, id);
        if (f.length) out.push("Feedback already given:\n" + f.map(([k, n]) => `  - [${k}] ${n.done ? (n.done.accepted ? "ACCEPTED" : n.done.rejected ? "REJECTED" : "DONE") : "open"}${n.about ? ` (${n.about})` : ""}${n.quote ? ` “${n.quote}”` : ""}${n.suggestion ? ` ⇒ “${n.suggestion}”` : ""}: ${n.note} — ${n.by || "Teacher"}`).join("\n"));
        if (!(p.text || "").trim()) issues.push(`"${p.title}" is empty`);
        ls.filter((l) => !byTitle[l.target]).forEach((l) => issues.push(`"${p.title}" links to missing passage "${l.target}"`));
      };
      order.forEach((id) => show(id, false));
      unreachable.forEach((id) => show(id, true));
      if (issues.length) out.push(`\n## Structural problems\n- ${issues.join("\n- ")}`);
      return out.join("\n");
    },
  },
  {
    name: "story_stats",
    description: "Who contributed what: per group and per student, the number of passages, words written, endings, and open/done feedback notes. Word counts per student are 'words added' tracked by the app (only from edits made after tracking started); 'created' counts the passages each student started.",
    inputSchema: { type: "object", properties: { story: { type: "string", description: "Story title or id" } }, required: ["story"] },
    annotations: { readOnlyHint: true },
    async run(db, a) {
      const s = await loadStory(db, await resolveStory(db, a.story));
      const G = {}, P = {};
      const g = (k) => (G[k] ||= { passages: 0, words: 0, empty: 0, endings: 0, choices: 0, fbOpen: 0, fbDone: 0, last: 0 });
      for (const [id, p] of Object.entries(s.passages)) {
        const x = g(p.group), w = words(p.text), ls = linksOf(p.text);
        x.passages++; x.words += w; if (!w) x.empty++; if (!ls.length && w) x.endings++; x.choices += ls.length;
        for (const f of Object.values(s.feedback[id] || {})) f.done ? x.fbDone++ : x.fbOpen++;
        const key = (n) => `${n}|${gName(s, p.group)}`;
        if (p.by) { const k = key(p.by); (P[k] ||= { name: p.by, group: gName(s, p.group), created: 0, w: 0, saves: 0, last: 0 }).created++; }
        for (const c of Object.values(p.contrib || {})) {
          const k = key(c.name), r = (P[k] ||= { name: c.name, group: gName(s, p.group), created: 0, w: 0, saves: 0, last: 0 });
          r.w += c.w || 0; r.saves += c.n || 0; r.last = Math.max(r.last, c.at || 0); x.last = Math.max(x.last, c.at || 0);
        }
      }
      const out = [`# ${s.meta.title} – contributions`, "", "## Groups", "group | passages | words | empty | endings | choices | feedback open/done | last edit"];
      for (const [k, x] of Object.entries(G).sort((a, b) => b[1].words - a[1].words))
        out.push(`${gName(s, k)} | ${x.passages} | ${x.words} | ${x.empty} | ${x.endings} | ${x.choices} | ${x.fbOpen}/${x.fbDone} | ${day(x.last) || "–"}`);
      out.push("", "## Students", "name | group | passages created | words added | saves | last edit");
      const ps = Object.values(P).sort((a, b) => b.w - a.w || b.created - a.created);
      if (!ps.length) out.push("(no student activity recorded yet)");
      for (const r of ps) out.push(`${r.name} | ${r.group} | ${r.created} | ${r.w} | ${r.saves} | ${day(r.last) || "–"}`);
      out.push("", "Note: names are typed by students when they join, so the same student may appear under two spellings.");
      return out.join("\n");
    },
  },
  {
    name: "add_feedback",
    description: "Leave feedback notes on passages. Students see each note next to their passage (with the quoted words highlighted) and tick it off when they've fixed it. A note can carry a suggestion (a corrected version of the quoted words) that the student can accept or reject with one click; the student's text only changes if they accept. Keep notes short and in simple English (students are EFL learners, grades 9–10). Several notes can be added in one call.",
    inputSchema: {
      type: "object",
      properties: {
        story: { type: "string", description: "Story title or id" },
        notes: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              passage: { type: "string", description: "Passage title or id" },
              note: { type: "string", description: "The feedback, e.g. 'Did you mean “from”? Check this word.'" },
              quote: { type: "string", description: "Optional: the exact words from the passage the note is about (shown highlighted). Copy them character for character." },
              suggestion: { type: "string", description: "Optional (needs quote): a corrected/polished version of the quoted words. Students see a 'Use suggestion' button that swaps quote → suggestion in their text, or 'No thanks'. Keep the student's ideas and voice; fix the English, don't add new content." },
              about: { type: "string", description: "Optional: short label, usually the checklist point, e.g. 'Real choices' or 'Wrong word'" },
            },
            required: ["passage", "note"],
          },
        },
      },
      required: ["story", "notes"],
    },
    async run(db, a) {
      const s = await loadStory(db, await resolveStory(db, a.story));
      const upd = {}, done = [], warn = [];
      for (const n of a.notes || []) {
        let pid;
        try { pid = findPassage(s, n.passage); } catch (e) { warn.push(e.message); continue; }
        const note = String(n.note || "").trim().slice(0, 1000);
        if (!note) continue;
        const v = { note, by: "Claude", at: Date.now() };
        if (n.quote) { v.quote = String(n.quote).slice(0, 200); if (!(s.passages[pid].text || "").includes(n.quote)) warn.push(`Quote “${n.quote}” not found word-for-word in "${s.passages[pid].title}" (saved anyway).`); }
        if (n.about) v.about = String(n.about).slice(0, 60);
        if (n.suggestion) { if (!n.quote) warn.push(`Suggestion for "${s.passages[pid].title}" ignored: it needs a quote to replace.`); else v.suggestion = String(n.suggestion).slice(0, 600); }
        const k = fid(); upd[`${pid}/${k}`] = v; done.push(`"${s.passages[pid].title}" [${k}]`);
      }
      if (done.length) await db.patch(`stories/${s.id}/feedback`, upd);
      return `Added ${done.length} note(s): ${done.join(", ") || "none"}` + (s.meta.feedback === false ? "\nNote: 'Students can see feedback' is OFF for this story, so students won't see these until the teacher turns it on." : "") + (warn.length ? "\nWarnings:\n- " + warn.join("\n- ") : "");
    },
  },
  {
    name: "list_feedback",
    description: "List feedback notes in a story, optionally only one group's, and only open or done ones. Use this to see what students have ticked off.",
    inputSchema: {
      type: "object",
      properties: {
        story: { type: "string" },
        group: { type: "string", description: "Optional group name" },
        status: { type: "string", enum: ["open", "done", "all"], description: "Default: all" },
      },
      required: ["story"],
    },
    annotations: { readOnlyHint: true },
    async run(db, a) {
      const s = await loadStory(db, await resolveStory(db, a.story));
      const onlyG = findGroup(s, a.group), st = a.status || "all";
      const out = [];
      for (const [pid, p] of Object.entries(s.passages)) {
        if (onlyG && p.group !== onlyG) continue;
        const f = fbList(s, pid).filter(([, n]) => st === "all" || (st === "done") === !!n.done);
        if (!f.length) continue;
        out.push(`"${p.title}" (${gName(s, p.group)}):`);
        f.forEach(([k, n]) => out.push(`  - [${k}] ${n.done ? `${n.done.accepted ? "ACCEPTED" : n.done.rejected ? "REJECTED" : "DONE"}${n.done.name ? " by " + n.done.name : ""}` : "open"}${n.about ? ` (${n.about})` : ""}${n.quote ? ` “${n.quote}”` : ""}${n.suggestion ? ` ⇒ “${n.suggestion}”` : ""}: ${n.note} — ${n.by || "Teacher"}`));
      }
      return out.join("\n") || "No matching feedback notes.";
    },
  },
  {
    name: "remove_feedback",
    description: "Delete feedback notes: one note by id, all notes on one passage, or all done notes in the story. Only do this when the teacher asks.",
    inputSchema: {
      type: "object",
      properties: {
        story: { type: "string" },
        note_ids: { type: "array", items: { type: "string" }, description: "Note ids to delete (from get_story or list_feedback)" },
        passage: { type: "string", description: "Delete all notes on this passage" },
        all_done: { type: "boolean", description: "Delete every note students have marked done" },
      },
      required: ["story"],
    },
    annotations: { destructiveHint: true },
    async run(db, a) {
      const s = await loadStory(db, await resolveStory(db, a.story));
      const upd = {};
      const ids = new Set(a.note_ids || []);
      for (const [pid, fs] of Object.entries(s.feedback))
        for (const [k, n] of Object.entries(fs || {}))
          if (ids.has(k) || (a.all_done && n.done)) upd[`${pid}/${k}`] = null;
      if (a.passage) {
        const pid = findPassage(s, a.passage);
        for (const k of Object.keys(upd)) if (k.startsWith(pid + "/")) delete upd[k];
        if (s.feedback[pid]) upd[pid] = null;
      }
      const n = Object.keys(upd).length;
      if (!n) return "Nothing matched, nothing deleted.";
      await db.patch(`stories/${s.id}/feedback`, upd);
      return `Deleted ${n} item(s).`;
    },
  },
  {
    name: "set_checklist",
    description: "Replace the story's feedback checklist (the criteria the teacher wants passages checked against). Shown in the Teacher panel. Only when the teacher asks.",
    inputSchema: {
      type: "object",
      properties: { story: { type: "string" }, checklist: { type: "string", description: "One point per line" } },
      required: ["story", "checklist"],
    },
    async run(db, a) {
      const id = await resolveStory(db, a.story);
      await db.put(`stories/${id}/meta/criteria`, String(a.checklist).trim().slice(0, 4000) || null);
      return "Checklist saved.";
    },
  },

  /* ----------------------------- writing ----------------------------- */
  {
    name: "add_passages",
    description: "Create one or more passages in a story (e.g. to build a story tree from text the teacher pasted, or to add new branches). Links are written in the text as [[What the reader clicks->Passage title]]; passages that links point to but that don't exist yet are created empty for the same group, as the app does. If x/y are left out, passages are laid out to the right of the passage that links to them. Titles must be unique in the story.",
    inputSchema: {
      type: "object",
      properties: {
        story: { type: "string" },
        passages: {
          type: "array", minItems: 1,
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              text: { type: "string", description: "Passage text with [[label->Target]] links" },
              group: { type: "string", description: "Group name that owns it (students can only edit their own group's passages). Default: Teacher" },
              x: { type: "number" }, y: { type: "number" },
            },
            required: ["title"],
          },
        },
        create_missing_targets: { type: "boolean", description: "Create empty passages for link targets that don't exist (default true)" },
      },
      required: ["story", "passages"],
    },
    async run(db, a) {
      const s = await loadStory(db, await resolveStory(db, a.story));
      const titles = new Map(Object.entries(s.passages).map(([id, p]) => [p.title, id]));
      const pos = Object.values(s.passages).map((p) => ({ x: +p.x || 0, y: +p.y || 0 }));
      const made = {}, order = [];
      const add = (title, text, group, x, y) => {
        const id = newPid(); made[id] = { title, text, group, x, y, by: "Claude", at: Date.now() }; titles.set(title, id); order.push(id); return id;
      };
      for (const p of a.passages) {
        const title = checkTitle(p.title);
        if (titles.has(title)) throw new Error(`A passage called "${title}" already exists – use edit_passage to change it.`);
        add(title, checkText(p.text), p.group ? findGroup(s, p.group) : TEACHER_GROUP, p.x, p.y);
      }
      if (a.create_missing_targets !== false)
        for (const id of [...order]) for (const l of linksOf(made[id].text)) if (!titles.has(l.target)) add(checkTitle(l.target), "", made[id].group, undefined, undefined);
      // layout: place unpositioned passages right of whichever passage links to them
      const all = { ...s.passages, ...made };
      const parentOf = {};
      for (const [id, p] of Object.entries(all)) for (const l of linksOf(p.text)) { const t = titles.get(l.target); if (t && made[t] && !parentOf[t] && t !== id) parentOf[t] = id; }
      const place = (id, depth = 0) => {
        const p = made[id];
        if (Number.isFinite(p.x) && Number.isFinite(p.y)) return;
        const par = parentOf[id] && depth < 50 ? all[parentOf[id]] : null;
        if (par && made[parentOf[id]]) place(parentOf[id], depth + 1);
        const base = par && Number.isFinite(+par.x) ? { x: +par.x + 260, y: +par.y } : { x: Math.max(80, ...pos.map((q) => q.x)) + 260, y: 200 };
        const sp = freeSpot(pos, base.x, base.y); p.x = sp.x; p.y = sp.y; pos.push(sp);
      };
      order.forEach((id) => place(id));
      const upd = {};
      for (const id of order) upd[id] = made[id];
      await db.patch(`stories/${s.id}/passages`, upd);
      return `Created ${order.length} passage(s): ${order.map((id) => `"${made[id].title}" (${gName(s, made[id].group)})`).join(", ")}`;
    },
  },
  {
    name: "edit_passage",
    description: "Change a passage: its text, title, owning group or map position. Renaming also updates every link that points to it. Students are graded on their own English, so only change student-written text when the teacher asks for it. Refuses if a student is editing that passage right now, unless force is true.",
    inputSchema: {
      type: "object",
      properties: {
        story: { type: "string" }, passage: { type: "string", description: "Passage title or id" },
        text: { type: "string" }, title: { type: "string", description: "New title" },
        group: { type: "string", description: "New owning group name, or 'Teacher'" },
        x: { type: "number" }, y: { type: "number" },
        force: { type: "boolean" },
      },
      required: ["story", "passage"],
    },
    async run(db, a) {
      const s = await loadStory(db, await resolveStory(db, a.story));
      const id = findPassage(s, a.passage), p = s.passages[id];
      const who = lockedBy(await db.get(`stories/${s.id}/locks/${id}`));
      if (who && !a.force) return `"${p.title}" is open for editing by ${who} right now. Try again in a minute, or use force (their next save may overwrite this).`;
      const P = `${id}`, upd = {}, done = [];
      if (a.text !== undefined) { upd[`${P}/text`] = checkText(a.text); done.push("text"); }
      if (a.group !== undefined) { upd[`${P}/group`] = findGroup(s, a.group); done.push("group"); }
      if (a.x !== undefined) { upd[`${P}/x`] = +a.x; done.push("x"); }
      if (a.y !== undefined) { upd[`${P}/y`] = +a.y; done.push("y"); }
      if (a.title !== undefined) {
        const nt = checkTitle(a.title);
        if (nt !== p.title) {
          if (Object.entries(s.passages).some(([k, q]) => k !== id && q.title === nt)) throw new Error(`Another passage is already called "${nt}".`);
          upd[`${P}/title`] = nt; done.push("title");
          for (const [k, q] of Object.entries(s.passages)) {
            const src = k === id && upd[`${P}/text`] !== undefined ? upd[`${P}/text`] : q.text;
            const nt2 = renameLinks(src, p.title, nt);
            if (nt2 !== src) upd[`${k}/text`] = nt2;
          }
        }
      }
      if (!done.length) return "Nothing to change.";
      await db.patch(`stories/${s.id}/passages`, upd);
      return `Updated "${p.title}": ${done.join(", ")}.`;
    },
  },
  {
    name: "delete_passages",
    description: "Delete passages (with their pictures and feedback). Links pointing to them stay in the other passages and show up as broken. Only when the teacher asks.",
    inputSchema: {
      type: "object",
      properties: { story: { type: "string" }, passages: { type: "array", items: { type: "string" }, minItems: 1, description: "Passage titles or ids" } },
      required: ["story", "passages"],
    },
    annotations: { destructiveHint: true },
    async run(db, a) {
      const s = await loadStory(db, await resolveStory(db, a.story));
      const upd = {}, names = [];
      for (const ref of a.passages) {
        const id = findPassage(s, ref);
        if (id === s.meta.start) throw new Error(`"${s.passages[id].title}" is the start passage – set another start first.`);
        upd[`passages/${id}`] = null; upd[`feedback/${id}`] = null; upd[`locks/${id}`] = null;
        [...(s.passages[id].text || "").matchAll(IMG_RE)].forEach((m) => (upd[`images/${m[1]}`] = null));
        names.push(s.passages[id].title);
      }
      await db.patch(`stories/${s.id}`, upd);
      return `Deleted: ${names.join(", ")}`;
    },
  },
  {
    name: "update_story_settings",
    description: "Change a story's settings – the same switches as the Teacher panel. Only the fields given are changed.",
    inputSchema: {
      type: "object",
      properties: {
        story: { type: "string" },
        title: { type: "string" },
        start_passage: { type: "string", description: "Title or id of the passage the story starts at" },
        students_can_write: { type: "boolean", description: "Open (true) or pause (false) writing" },
        read_aloud: { type: "boolean", description: "Read-aloud button in Play mode" },
        students_can_add_pictures: { type: "boolean" },
        check_my_writing: { type: "boolean", description: "LanguageTool 'Check my writing' button for students" },
        students_see_feedback: { type: "boolean" },
        checklist: { type: "string", description: "Feedback checklist, one point per line" },
      },
      required: ["story"],
    },
    async run(db, a) {
      const s = await loadStory(db, await resolveStory(db, a.story));
      const m = {}, done = [];
      const map = { title: "title", students_can_write: "open", read_aloud: "tts", students_can_add_pictures: "images", check_my_writing: "grammar", students_see_feedback: "feedback", checklist: "criteria" };
      for (const [k, f] of Object.entries(map)) if (a[k] !== undefined) { m[f] = typeof a[k] === "string" ? a[k].trim() || null : a[k]; done.push(`${k} → ${a[k]}`); }
      if (m.title === null) throw new Error("The title can't be empty.");
      if (a.start_passage !== undefined) { m.start = findPassage(s, a.start_passage); done.push(`start → ${s.passages[m.start].title}`); }
      if (!done.length) return "Nothing to change.";
      await db.patch(`stories/${s.id}/meta`, m);
      return `"${s.meta.title}": ${done.join("; ")}`;
    },
  },
  {
    name: "create_story",
    description: "Create a new story with a Start passage. Writing starts paused. Add groups with add_group.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string" },
        start_text: { type: "string", description: "Text of the Start passage (with [[label->Target]] links). Missing targets are created empty." },
      },
      required: ["title"],
    },
    async run(db, a) {
      const id = "s" + Date.now().toString(36), sp = newPid();
      const text = checkText(a.start_text ?? "Write the opening of the story here.\n\n[[First choice->Choice A]]\n[[Second choice->Choice B]]");
      const passages = { [sp]: { title: "Start", text, group: TEACHER_GROUP, x: 80, y: 200, by: "Claude", at: Date.now() } };
      let y = 60;
      for (const l of linksOf(text)) if (l.target !== "Start" && !Object.values(passages).some((p) => p.title === l.target)) { passages[newPid()] = { title: checkTitle(l.target), text: "", group: TEACHER_GROUP, x: 380, y, by: "Claude", at: Date.now() }; y += 140; }
      await db.put(`stories/${id}`, { meta: { title: String(a.title).trim() || "Untitled", open: false, start: sp, ifid: crypto.randomUUID().toUpperCase(), created: Date.now() }, groups: {}, passages });
      return `Created story "${a.title}" (id ${id}) with ${Object.keys(passages).length} passage(s). Writing is paused.`;
    },
  },
  {
    name: "delete_story",
    description: "Delete a whole story and its group codes. Cannot be undone. Only when the teacher explicitly asks; confirm must be the story's exact title.",
    inputSchema: { type: "object", properties: { story: { type: "string" }, confirm: { type: "string", description: "The story's exact title" } }, required: ["story", "confirm"] },
    annotations: { destructiveHint: true },
    async run(db, a) {
      const id = await resolveStory(db, a.story);
      const meta = (await db.get(`stories/${id}/meta`)) || {};
      if (a.confirm !== meta.title) throw new Error(`To delete, confirm must be exactly "${meta.title}".`);
      const upd = { [`stories/${id}`]: null };
      (await codesFor(db, id)).forEach(([k]) => (upd[`codes/${k}`] = null));
      await db.patch("", upd);
      return `Deleted "${meta.title}".`;
    },
  },
  {
    name: "add_group",
    description: "Add a group to a story and give it a join code.",
    inputSchema: { type: "object", properties: { story: { type: "string" }, name: { type: "string" } }, required: ["story", "name"] },
    async run(db, a) {
      const s = await loadStory(db, await resolveStory(db, a.story));
      const name = String(a.name).trim().slice(0, 60);
      if (Object.values(s.groups).some((g) => g.name === name)) throw new Error(`There is already a group called "${name}".`);
      const g = "g" + Date.now().toString(36) + Math.random().toString(36).slice(2, 4), code = await genCode(db);
      await db.patch("", { [`stories/${s.id}/groups/${g}`]: { name, color: COLORS[Object.keys(s.groups).length % COLORS.length] }, [`codes/${code}`]: { story: s.id, group: g } });
      return `Added "${name}" with join code ${code}.`;
    },
  },
  {
    name: "update_group",
    description: "Rename a group, give it a new join code (the old one stops working), or remove it (its code stops working and its passages move to the teacher).",
    inputSchema: {
      type: "object",
      properties: {
        story: { type: "string" }, group: { type: "string" },
        rename_to: { type: "string" }, new_code: { type: "boolean" }, remove: { type: "boolean" },
      },
      required: ["story", "group"],
    },
    annotations: { destructiveHint: true },
    async run(db, a) {
      const s = await loadStory(db, await resolveStory(db, a.story));
      const g = findGroup(s, a.group);
      if (g === TEACHER_GROUP) throw new Error("The Teacher group can't be changed.");
      const codes = (await codesFor(db, s.id)).filter(([, c]) => c.group === g).map(([k]) => k);
      const upd = {}, done = [];
      if (a.remove) {
        upd[`stories/${s.id}/groups/${g}`] = null;
        codes.forEach((k) => (upd[`codes/${k}`] = null));
        let n = 0; for (const [id, p] of Object.entries(s.passages)) if (p.group === g) { upd[`stories/${s.id}/passages/${id}/group`] = TEACHER_GROUP; n++; }
        done.push(`removed ${s.groups[g].name} (${n} passages moved to Teacher)`);
      } else {
        if (a.rename_to) {
          const nm = String(a.rename_to).trim().slice(0, 60);
          if (Object.entries(s.groups).some(([k, v]) => k !== g && v.name === nm)) throw new Error(`Another group is already called "${nm}".`);
          upd[`stories/${s.id}/groups/${g}/name`] = nm; done.push(`renamed to ${nm}`);
        }
        if (a.new_code) { codes.forEach((k) => (upd[`codes/${k}`] = null)); const c = await genCode(db); upd[`codes/${c}`] = { story: s.id, group: g }; done.push(`new code ${c} (old: ${codes.join("/") || "none"})`); }
      }
      if (!done.length) return "Nothing to change.";
      await db.patch("", upd);
      return done.join("; ");
    },
  },
];

/* ------------------------------ MCP glue ------------------------------ */
const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

async function handleRpc(msg, env) {
  const { id, method, params = {} } = msg;
  if (id === undefined || id === null) return null; // notification
  switch (method) {
    case "initialize": {
      const v = PROTOCOLS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOLS[0];
      return rpcResult(id, {
        protocolVersion: v,
        capabilities: { tools: {} },
        serverInfo: SERVER,
        instructions: "StoryWeaver is Brandon Archer's collaborative choose-your-own-adventure writing app for his EFL classes (grades 9–10). Students write in groups and use only first names. Read stories with get_story, see contributions with story_stats, give feedback with add_feedback, and change stories, passages, groups and settings with the other tools. Students are graded on their own English: when checking their writing, flag problems with add_feedback (especially wrong-but-real words like form/from, there/their), with a hint and, where useful, a polished version of the sentence as a suggestion the student can accept or reject; only edit student-written text when the teacher asks. When asked to check a story, use the teacher's checklist from get_story.",
      });
    }
    case "ping": return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: TOOLS.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, ...(annotations ? { annotations } : {}) })) });
    case "tools/call": {
      const t = TOOLS.find((x) => x.name === params.name);
      if (!t) return rpcError(id, -32602, `Unknown tool ${params.name}`);
      try {
        const text = await t.run(fb(env), params.arguments || {});
        return rpcResult(id, { content: [{ type: "text", text }] });
      } catch (e) {
        return rpcResult(id, { content: [{ type: "text", text: "Error: " + (e.message || e) }], isError: true });
      }
    }
    case "resources/list": return rpcResult(id, { resources: [] });
    case "prompts/list": return rpcResult(id, { prompts: [] });
    default: return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/mcp\/([^/]+)\/?$/);
    if (!m || !env.CONNECTOR_TOKEN || !safeEqual(m[1], env.CONNECTOR_TOKEN)) return new Response("Not found", { status: 404 });
    if (req.method === "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "POST" } });
    if (req.method === "DELETE") return new Response(null, { status: 204 });
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    let body;
    try { body = await req.json(); } catch { return Response.json(rpcError(null, -32700, "Parse error"), { status: 400 }); }
    const batch = Array.isArray(body);
    const out = (await Promise.all((batch ? body : [body]).map((x) => handleRpc(x, env)))).filter(Boolean);
    if (!out.length) return new Response(null, { status: 202 });
    return Response.json(batch ? out : out[0]);
  },
};
