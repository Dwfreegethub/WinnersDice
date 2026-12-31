import * as fs from "fs";
import * as path from "path";
import { createHash } from "crypto";

// ============================================================
// FEEDBACK, the same in every bot.
//
// The original is BC-Bot/shared/feedback.ts. Each bot has an exact copy in its src folder, because it can't be
// built from outside it. Change the original, then `node sync.js copy` there; `node sync.js` says which copies differ.
// Nothing about one bot belongs in here: that goes in the FeedbackHost it hands over.
//
//   - /bot feedback <text>, or bare and then the text in the next whisper. Admins hear about it wherever they are
//   - /bot feedback list, /bot feedback remove, /bot setstatus, and an admin writing it down for somebody else
//   - people are told once what came of theirs, with a note if there is one
//   - replies.json: messages and statuses written by hand while the bot runs, read again whenever somebody comes in
//   - what somebody whispers back to a reply is kept as their answer
//
// Files, all beside package.json: feedback_status.json, feedback.log, replies.json, replies_sent.json.
// They're read again when something else changed them: a second room of the same bot, or somebody by hand.
//
// replies.json is a list of these. Each does its work once; a changed text counts as a new one.
//   { "memberNumber": 123, "name": "Ivy", "message": "Hi!" }                      whispered the next time they come in
//   { "memberNumber": 123, "item": 2, "status": "implemented" }                   item number as in the list, or "all"
//   { "memberNumber": 123, "item": 2, "status": "maybe_later", "message": "..." } the message goes under their item
// A message can also be a list of lines. "hostNote" is only for the log.
// ============================================================

export const FEEDBACK_LABELS = {
    pending: "⏳ Pending review",
    reviewing: "🔍 Reviewing",
    testing: "🧪 Testing",
    researching: "🔬 Researching — we're looking into this!",
    implemented: "✅ Implemented",
    partly_implemented: "🔧 Partly implemented",
    maybe_later: "💡 Maybe later. We like it, no promises",
    declined: "❌ Declined",
    // For compliments: "implemented" would read oddly next to "great game!".
    thanks: "💕 Thank you — that made our day!",
    // A bug we couldn't reproduce: neither fixed nor turned down.
    closed: "📁 Closed — we couldn't make it happen again. If it does, please tell us!",
    noted: "📝 Noted — if this persists, please check that you've whitelisted the bot or allowed its permissions",
    need_info: "📝 Need more info — if you're still having this issue, please whisper me the details",
} as const;

export type FeedbackStatus = keyof typeof FEEDBACK_LABELS;
const STATUSES = Object.keys(FEEDBACK_LABELS) as FeedbackStatus[];
// Still being worked on: one "we're reviewing it" for all of them. Every other status is told once per item.
const IN_PROGRESS: ReadonlySet<FeedbackStatus> = new Set<FeedbackStatus>(["pending", "reviewing", "testing", "researching"]);

export interface FeedbackItem {
    timestamp: string;
    text: string;
    status: FeedbackStatus;
    /** They've been told about this status. */
    statusShown?: boolean;
    /** Shown to them under the status. */
    note?: string;
    /** What we had whispered them, if this is their answer to it. */
    answerTo?: string;
}

export interface FeedbackEntry {
    name: string;
    items: FeedbackItem[];
    /** When they were last told that we're reviewing it. */
    reviewingAckDate?: string;
}

/** What the bot has to offer. */
export interface FeedbackHost {
    /** The folder with the bot's files. */
    readonly folder: string;
    /** How this bot's commands are typed: "/bot " or "!". */
    readonly prefix: string;
    /** "room" or "game", as in "Thanks for helping us improve the room!". */
    readonly place: string;
    /** The reminder on the way out. */
    readonly nudge: string;
    readonly admins: number[];
    /** Whispers someone in the room, in parts if it's too long for BC. */
    whisper(member: number, text: string): void;
    /** Reaches an admin who isn't in the room, usually with a beep. */
    tellAway(admin: number, text: string): void;
    isInRoom(member: number): boolean;
    /** Everyone in the room but the bot. */
    present(): number[];
    nameFor(member: number): string;
    /** Someone in the room, by the first word an admin typed after "feedback". Null if that's no name. */
    personNamed(word: string): number | null;
    log(text: string): void;
    logError(text: string): void;
    timestamp(): string;
    /** After somebody's feedback is saved. */
    saved?(member: number): void;
    /** Everything a person in replies.json whispers is an answer, for a bot that expects no other whispers. */
    readonly answersAlways?: boolean;
    /** Other names for replies.json and replies_sent.json. */
    readonly repliesFile?: string;
    readonly sentFile?: string;
}

interface Reply { member: number; name: string; message: string; item?: number | "all"; status?: FeedbackStatus; hostNote?: string; key: string }

const STATUS_FILE = "feedback_status.json", LOG_FILE = "feedback.log";
const NUDGE_CHANCE = 0.2;                  // 1 in 5
const ASKED_MS = 5 * 60 * 1000;            // how long a bare "feedback" waits for the text
const PROXY_MS = 60 * 1000;                // and an admin's yes or no
const ANSWER_MS = 10 * 60 * 1000;          // how long a whisper counts as an answer to what we said
const NEVER_MIND = /^\W*(never\s*mind|cancel|stop|nothing|forget\s+it)\W*$/i;

export class Feedback {
    private entries: Record<string, FeedbackEntry> = {};
    private asked: Map<number, number> = new Map();      // bare "feedback": until when
    private proxies: Map<number, { target: number; name: string; text: string; until: number }> = new Map();   // by admin
    private told: Map<number, { text: string; until: number }> = new Map();   // what they may answer
    private replies: Reply[] = [];
    private stamps: Record<string, string> = {};         // of each file, as we last read or wrote it
    private sent: Set<string> = new Set();
    private everyoneDone = false;

    constructor(private readonly host: FeedbackHost) {}

    public load(): void {
        this.entries = this.read<Record<string, FeedbackEntry>>(STATUS_FILE) ?? {};
        const sent = this.read<Array<string | number>>(this.sentFile) ?? [];
        this.sent = new Set(sent.filter((k): k is string => typeof k === "string"));
        this.readReplies();
        // GreeterBot's oldest file had only member numbers: they'd had every message there was.
        const old = sent.filter(k => typeof k === "number");
        if (old.length) { for (const r of this.replies) if (old.includes(r.member)) this.sent.add(r.key); this.saveSent(); }
    }

    // ---- sending it in ----

    /** Everything after "feedback". */
    public command(member: number, args: string): void {
        const text = args.trim(), [first, ...rest] = text.split(/\s+/), word = first.toLowerCase();
        if (!text) { this.prompt(member); return; }
        if (word === "list" && !rest.length) { this.list(member); return; }
        if (word === "remove" && /^\d+$/.test(rest[0] ?? "") && this.isAdmin(member)) { this.remove(member, rest); return; }
        if (rest.length && this.isAdmin(member)) {
            const target = this.host.personNamed(first);
            if (target !== null && target !== member) {
                const name = this.host.nameFor(target);
                this.proxies.set(member, { target, name, text: text.slice(first.length).trim(), until: Date.now() + PROXY_MS });
                this.host.whisper(member, `Is this feedback from ${name}? (yes/no) After a no it's saved under your own name.`);
                return;
            }
        }
        this.submit(member, text);
    }

    /** Saves it as it is, also if it starts with a word that's a command. */
    public submit(member: number, text: string, thanks = "Thank you for your feedback! 💬 We read everything and really appreciate it."): void {
        this.keep(member, this.host.nameFor(member), text);
        this.host.whisper(member, thanks);
    }

    /** Asks for it. Their next whisper is the text. */
    public prompt(member: number): void {
        this.asked.set(member, Date.now() + ASKED_MS);
        this.host.whisper(member, "What's your feedback? Tell me in one whisper. It goes to the people who run this " + this.host.place + ", with your name. Or: never mind");
    }

    /** Whether their next whisper is their feedback. */
    public isWaiting(member: number): boolean { return (this.asked.get(member) ?? 0) > Date.now(); }

    /** They did something else instead, so what they say next isn't feedback. */
    public dropQuestion(member: number): void { this.asked.delete(member); }

    /** A whisper that may be what we asked for. True if it was. */
    public takes(member: number, said: string): boolean {
        const proxy = this.proxyOf(member), yes = /^\W*(y|yes)\W*$/i.test(said);
        if (proxy && (yes || /^\W*(n|no)\W*$/i.test(said))) {
            this.proxies.delete(member);
            if (yes) this.keep(proxy.target, proxy.name, proxy.text, member); else this.keep(member, this.host.nameFor(member), proxy.text);
            this.host.whisper(member, yes ? `Saved as feedback from ${proxy.name}.` : "Saved under your own name.");
            return true;
        }
        if (!this.isWaiting(member)) return false;
        this.dropQuestion(member);
        if (/^[!/]/.test(said)) return false;
        if (NEVER_MIND.test(said)) this.host.whisper(member, "Never mind, then."); else this.submit(member, said.trim());
        return true;
    }

    /** A whisper the bot has no other use for: an answer to what we told them, perhaps. True if it was. */
    public answers(member: number, said: string): boolean {
        const text = said.trim(), told = this.told.get(member);
        const open = !!told && told.until > Date.now(), always = !!this.host.answersAlways && this.repliesFor(member).length > 0;
        if (!(open || always) || !/\p{L}/u.test(text) || /^[!/]/.test(text)) return false;
        if (open) told!.until = Date.now() + ANSWER_MS;   // there may be more coming
        this.keep(member, this.host.nameFor(member), text, null, told?.text ?? this.repliesFor(member).slice(-1)[0].message);
        this.host.whisper(member, "Thank you, I've passed that on. 💌");
        return true;
    }

    /** They said it out loud. */
    public outLoud(member: number): void {
        this.host.whisper(member, `Feedback is private. ${this.host.prefix === "!" ? "Whisper me" : "Type"} ${this.host.prefix}feedback and your message, so it stays between us.`);
    }

    /** Now and then, when somebody is done with something. */
    public suggest(member: number): void {
        if (Math.random() < NUDGE_CHANCE) this.host.whisper(member, this.host.nudge);
    }

    public hasGiven(member: number): boolean { return !!this.entries[String(member)]?.items.length; }

    public left(member: number): void { this.asked.delete(member); this.proxies.delete(member); this.told.delete(member); }

    private keep(member: number, name: string, text: string, by: number | null = null, answerTo?: string): void {
        const timestamp = this.host.timestamp(), about = answerTo && short(answerTo);
        this.append(`[${timestamp}] ${name} (#${member}): ${text}${about ? ` (answer to "${about}")` : ""}\n`);
        this.host.log(`Feedback from ${name} (#${member}): ${text}`);
        this.refresh();
        const entry = this.entries[String(member)] ??= { name, items: [] };
        entry.name = name;
        entry.items.push({ timestamp, text, status: "reviewing", ...(about ? { answerTo: about } : {}) });
        // They've just been thanked for an answer, so no "we're reviewing it" on top.
        if (about) entry.reviewingAckDate = new Date().toISOString();
        this.save();
        this.host.saved?.(member);
        const news = about ? `📝 ${name} (#${member}) answered "${about}": ${text}` : `📝 New feedback from ${name} (#${member}): ${text}`;
        for (const admin of this.host.admins) {
            if (admin === member || admin === by) continue;
            if (this.host.isInRoom(admin)) this.host.whisper(admin, news); else this.host.tellAway(admin, news.slice(0, 900));
        }
    }

    // ---- for admins ----

    public list(member: number): void {
        if (!this.isAdmin(member)) { this.host.whisper(member, "That's an admin-only command."); return; }
        this.readReplies();
        const all = Object.entries(this.entries).filter(([k]) => /^\d+$/.test(k));
        const lines = all.flatMap(([number, entry]) => [`${entry.name} (#${number}):`, ...entry.items.map((item, i) =>
            `  ${i + 1}. [${labelOf(item.status).split(/ — |\. /)[0]}] ${item.text}${item.answerTo ? ` (answer to "${item.answerTo}")` : ""}${item.note ? ` 💡 ${item.note}` : ""}`)]);
        this.host.whisper(member, lines.length ? `=== Feedback ===\n${lines.join("\n")}` : "No feedback recorded yet.");
    }

    /** Everything after "setstatus": who, which item or all, the status, and a note if they like. */
    public setStatus(member: number, args: string): void {
        if (!this.isAdmin(member)) { this.host.whisper(member, "That's an admin-only command."); return; }
        const say = (text: string) => this.host.whisper(member, text), parts = args.trim().split(/\s+/);
        if (STATUSES.includes(parts[1]?.toLowerCase() as FeedbackStatus)) parts.splice(1, 0, "all");
        const [who, which = "", word = "", ...note] = parts, status = word.toLowerCase() as FeedbackStatus;
        if (!/^\d+$/.test(who) || !/^(all|\d+)$/i.test(which)) {
            say(`Usage: ${this.host.prefix}setstatus <member number> <item number or all> <status> [a note for them]\nThe item numbers are in ${this.host.prefix}feedback list.`);
            return;
        }
        if (!STATUSES.includes(status)) { say(`Invalid status. Valid: ${STATUSES.join(", ")}`); return; }
        const changed = this.change(Number(who), /^all$/i.test(which) ? "all" : Number(which), status, note.join(" "));
        if (typeof changed === "string") { say(changed); return; }
        const name = this.entries[who].name;
        say(!changed ? `Nothing to change: already "${status}".`
            : `Updated ${changed} feedback item(s) for ${name} (#${who}) to "${status}".${IN_PROGRESS.has(status) ? "" : " They'll hear it the next time they come in."}`);
    }

    // For what was never meant as feedback. feedback.log keeps the line.
    private remove(admin: number, [who, which]: string[]): void {
        this.refresh();
        const entry = this.entries[who], n = Number(which);
        if (!entry?.items[n - 1]) {
            this.host.whisper(admin, entry && which ? `${entry.name} (#${who}) has no item ${which}.` : `Usage: ${this.host.prefix}feedback remove <member number> <item number>`);
            return;
        }
        const [gone] = entry.items.splice(n - 1, 1);
        if (!entry.items.length) delete this.entries[who];
        this.save();
        this.host.whisper(admin, `Removed from ${entry.name} (#${who}): "${gone.text}". Their later items move up one number.`);
    }

    // Only touches what's different, so nobody hears the same thing twice. How many, or what's wrong.
    private change(member: number, which: number | "all", status: FeedbackStatus, note: string): number | string {
        this.refresh();
        const entry = this.entries[String(member)];
        if (!entry?.items.length) return `No feedback found for player #${member}.`;
        if (which !== "all" && !entry.items[which - 1]) return `${entry.name} (#${member}) has ${entry.items.length} feedback item(s), so no item ${which}.`;
        let changed = 0;
        for (const item of which === "all" ? entry.items : [entry.items[which - 1]]) {
            if (item.status === status && (!note || item.note === note)) continue;
            if (note) item.note = note; else if (item.status !== status) delete item.note;   // it was about the old status
            item.status = status;
            item.statusShown = false;
            changed++;
        }
        if (changed) this.save();
        return changed;
    }

    // ---- telling people ----

    /** Somebody came in: replies for them, and what came of their feedback. */
    public arrived(member: number): void {
        this.readReplies();
        for (const r of this.repliesFor(member)) {
            if (r.status || this.sent.has(r.key)) continue;
            this.host.whisper(member, r.message);
            this.told.set(member, { text: r.message, until: Date.now() + ANSWER_MS });
            this.sent.add(r.key);
            this.saveSent();
            this.host.log(`Whispered ${this.host.nameFor(member)} (#${member}) a reply: ${r.hostNote ?? short(r.message)}`);
        }
        const entry = this.entries[String(member)];
        if (!entry) return;
        const news = entry.items.filter(i => !IN_PROGRESS.has(i.status) && !i.statusShown);
        if (news.length) {
            const lines = news.map((i, n) => `${n + 1}. "${i.text}" — ${labelOf(i.status)}${i.note ? `\n     💬 ${i.note}` : ""}`);
            this.host.whisper(member, `Hi ${entry.name}! An update on the feedback you sent us:\n${lines.join("\n")}\n\nThanks for helping us improve the ${this.host.place}! 💕`);
            for (const i of news) i.statusShown = true;
            const last = news[news.length - 1];
            this.told.set(member, { text: last.note ?? last.text, until: Date.now() + ANSWER_MS });
        }
        const since = entry.reviewingAckDate ? new Date(entry.reviewingAckDate) : null;
        const fresh = entry.items.some(i => IN_PROGRESS.has(i.status) && (!since || new Date(i.timestamp) > since));
        if (fresh) {
            this.host.whisper(member, `Hi ${entry.name}! We've received your feedback and are reviewing it. We'll let you know when there's an update!`);
            entry.reviewingAckDate = new Date().toISOString();
        }
        if (news.length || fresh) this.save();
    }

    /** Once after a start, for who's in the room already. Late, so it doesn't land in the middle of everything else. */
    public everyoneOnce(): void {
        if (this.everyoneDone) return;
        this.everyoneDone = true;
        this.host.present().forEach((m, i) => setTimeout(() => { if (this.host.isInRoom(m)) this.arrived(m); }, 10000 + i * 1500));
    }

    // ---- replies.json ----

    private repliesFor(member: number): Reply[] { return this.replies.filter(r => r.member === member); }

    // Only if the file changed. One that doesn't parse, half saved perhaps, leaves things as they were.
    private readReplies(): void {
        this.refresh();
        const file = path.join(this.host.folder, this.repliesFile);
        try {
            if (!this.isNew(this.repliesFile)) return;
            const list = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
            if (!Array.isArray(list)) throw new Error("it must be a list: [ {...}, {...} ]");
            this.replies = list.map((e, i) => this.replyFrom(e, i + 1)).filter((r): r is Reply => r !== null);
            this.host.log(`Read ${this.repliesFile}: ${this.replies.length} reply(s), ${this.replies.filter(r => !this.sent.has(r.key)).length} not sent yet.`);
        } catch (err: any) {
            this.host.logError(`${this.repliesFile} could not be read (${err.message}). Keeping the last good copy.`);
            return;
        }
        this.applyStatuses();
    }

    private replyFrom(e: any, n: number): Reply | null {
        const message = (Array.isArray(e?.message) ? e.message.join("\n") : typeof e?.message === "string" ? e.message : "").trim();
        const { memberNumber: member, status, item } = e ?? {}, wrong = !Number.isInteger(member) ? "it needs a memberNumber"
            : status === undefined ? (message ? null : "it needs a message or a status")
            : !STATUSES.includes(status) ? `"${status}" is no status. Valid: ${STATUSES.join(", ")}`
            : item === "all" || Number.isInteger(item) ? null : 'with a status it needs an item: a number from the list, or "all"';
        if (wrong) { this.host.logError(`${this.repliesFile} entry ${n} skipped: ${wrong}.`); return null; }
        // What was sent before this file had statuses is known by the message alone, untrimmed.
        const same = status === undefined ? (Array.isArray(e.message) ? e.message.join("\n") : e.message) : JSON.stringify([item, status, message]);
        return { member, name: String(e.name ?? `#${member}`), message, item, status, hostNote: e.hostNote, key: `${member}:${createHash("sha1").update(same).digest("hex").slice(0, 12)}` };
    }

    // Statuses go in at once, so the list shows them. The person hears it when they come in.
    private applyStatuses(): void {
        for (const r of this.replies) {
            if (!r.status || this.sent.has(r.key)) continue;
            const changed = this.change(r.member, r.item!, r.status, r.message);
            if (typeof changed === "string") { this.host.logError(`${this.repliesFile}: ${changed}`); continue; }
            this.sent.add(r.key);
            this.saveSent();
            this.host.log(`${this.repliesFile}: ${r.name} (#${r.member}) item ${r.item} is now "${r.status}".`);
        }
    }

    // ---- files ----

    private get repliesFile(): string { return this.host.repliesFile ?? "replies.json"; }
    private get sentFile(): string { return this.host.sentFile ?? "replies_sent.json"; }

    // Whether it changed since we last read or wrote it.
    private isNew(name: string): boolean {
        const s = fs.statSync(path.join(this.host.folder, name), { throwIfNoEntry: false });
        const stamp = s ? `${s.mtimeMs}:${s.size}` : "", before = this.stamps[name];
        this.stamps[name] = stamp;
        return !!stamp && stamp !== before;
    }

    // Before anything is looked up or changed.
    private refresh(): void {
        const again = <T>(name: string): T | null => {
            try { return this.isNew(name) ? JSON.parse(fs.readFileSync(path.join(this.host.folder, name), "utf8").replace(/^\uFEFF/, "")) : null; } catch (err) {
                this.host.logError(`${name} changed, but can't be read (${err}). Going on with what I had.`);
                return null;
            }
        };
        this.entries = again<Record<string, FeedbackEntry>>(STATUS_FILE) ?? this.entries;
        const sent = again<string[]>(this.sentFile);
        if (sent) this.sent = new Set(sent);
    }

    // A damaged file is set aside for a look, and the copy is used.
    private read<T>(name: string): T | null {
        const file = path.join(this.host.folder, name);
        if (!this.isNew(name)) return null;
        try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (err) { this.host.logError(`${name} is damaged: ${err}`); }
        try {
            fs.renameSync(file, `${file}.broken-${Date.now()}`);
            const copy = JSON.parse(fs.readFileSync(`${file}.bak`, "utf8"));
            fs.copyFileSync(`${file}.bak`, file);
            this.host.log(`Using the backup of ${name} instead.`);
            return copy;
        } catch (err) {
            this.host.logError(`No usable backup of ${name} (${err}). Starting without it.`);
            return null;
        }
    }

    // Written beside the old one and swapped in, so a crash can't leave half a file.
    private write(name: string, data: unknown): void {
        const file = path.join(this.host.folder, name), text = JSON.stringify(data, null, 2);
        try {
            fs.writeFileSync(`${file}.tmp`, text, "utf8");
            try { fs.renameSync(`${file}.tmp`, file); } catch { fs.writeFileSync(file, text, "utf8"); }   // Windows, while something has it open
            this.isNew(name);
            fs.copyFileSync(file, `${file}.bak`);
        } catch (err) {
            this.host.logError(`Failed to save ${name}: ${err}`);
        }
    }

    private save(): void { this.write(STATUS_FILE, this.entries); }
    private saveSent(): void { this.write(this.sentFile, [...this.sent]); }

    private append(line: string): void {
        try { fs.appendFileSync(path.join(this.host.folder, LOG_FILE), line, "utf8"); } catch (err) { this.host.logError(`Failed to write ${LOG_FILE}: ${err}`); }
    }

    private isAdmin(member: number): boolean { return this.host.admins.includes(member); }

    private proxyOf(admin: number): { target: number; name: string; text: string } | null {
        const p = this.proxies.get(admin);
        return p && p.until > Date.now() ? p : null;
    }
}

const labelOf = (status: FeedbackStatus): string => FEEDBACK_LABELS[status] ?? status;
const short = (text: string): string => { const line = text.replace(/\s+/g, " ").trim(); return line.length > 60 ? `${line.slice(0, 57)}...` : line; };
