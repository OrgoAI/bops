import "server-only";
import { BOPS_TIERS, type BopsTier } from "@/cloud/protocol";
import {
  CO_OWNER_WORDS,
  ADMIN_WORDS,
  emailOf,
  KEYS_WORDS,
  WORDS,
  type FullAccess,
  type Invite,
  type InviteSent,
  type MemberRole,
  type MembersInfo,
  type MembersRefusal,
  type MemberSeats,
  type Person,
  type SeatsError,
} from "@/lib/members";
import { accessKey, accessOf, cleanAccess, currentFor, fitComputer, inviteDefault, isAccessLevel, isComputerUse, isCoOwner, timeOf, usesComputer, type MemberAccess, type MemberAccessMap } from "@/lib/member-access";
import { PEOPLE_CAPS } from "@/lib/plan-includes";
import { MAIN_WORKSPACE, runnerKeyMade, workspaceOf } from "@/lib/types";
import { trackServerEvent } from "./analytics";
import { notePeopleIn } from "./apps-for-members";
import { reachableFromComputers } from "./composio";
import { computerToolOn } from "./computer-task";
import { findBopsWorkspace, MEMBER_CO_OWNER_ROUTE, MEMBER_COMPUTER_ROUTE, MEMBER_KEYS_ROUTE, orgoMembers, type OrgoInvite, type OrgoMember } from "./orgo";
import { loadOrgoKey, orgoOrigin } from "./orgo-auth";
import { cloudDoes } from "./cloud-caps";
import { onRunner } from "./persist";
import { getState, stateInCloud } from "./store";
import { setMemberAccess } from "./workspaces";

/*
 * The People sheet's server (app/api/members): who can see the user's bots' computers on Orgo, and
 * changes to that. It's the membership of the user's own Orgo workspace named "bops", found and never
 * made (findBopsWorkspace), never a workspace the app names: an id from the request is never read. Every
 * call runs on the signed-in key alone (orgoMembers), and only where the state lives in Bops Cloud: a
 * self-hosted or hosted server can keep its own keys on the bots' computers, so it points at orgo.ai.
 *
 * orgo-web decides who may be added (Free nobody, Pro 2 people, Max up to 5) and sends its numbers with
 * the list (seats); this puts its answers in the app's words. Only those numbers let anyone in: an
 * orgo-web that sends none is one from before its plan rule (lib/workspace-seats.ts), where nothing holds
 * the workspace to a plan and View only can read the commands the bots run (its timeline), so nobody is
 * added from here until it has shipped (ORGO_NOT_READY). Taking access away always works. Nothing here
 * logs or tracks an email.
 *
 * What each person may do with the Bops workspace's bots (none, read or write per bot, and for the bots
 * not named: lib/member-access.ts) is Bops' own, kept here on that workspace (Workspace.memberAccess,
 * setMemberAccess) by their email, or a guest's user id. It's the Bops workspace whose Orgo workspace the
 * sheet lists (sheetWs), where Bops Cloud reads it. It's kept once Orgo has the invite or the change,
 * never under a key the window sent, and forgotten when they're removed or their invite is cancelled, or
 * when Orgo no longer lists them or lists them as joined since it was set, as the sheet or the Mac's look
 * at the runners reads (forgetGone). Each entry says when it was set, and whether with an invite, so Bops
 * Cloud shows it only for the membership it was set for (member-access.ts currentFor).
 *
 * Use its computer is orgo-web's to keep (it decides root on the bots' computers on orgo.ai, and Bops Cloud goes by
 * it), so a change to it goes to orgo-web first (orgoMembers.setComputer) and is kept here only once orgo-web took it;
 * one orgo-web turns down changes nothing, the bots picked with it neither. The copy here follows orgo-web's list too
 * (followComputer), and the sheet shows orgo-web's where it says. It comes with Write (fitComputer): access that leaves
 * someone no Write turns it off there too. An invite never has it: there's no member to give it to yet, so the owner
 * turns it on once they've joined. Nobody has it until the owner turns it on.
 */

/** A route's answer: its status and JSON. */
export type Answer = { status: number; body: MembersInfo | MembersRefusal | InviteSent | { ok: true } | { count: number } | { state: string } };
type Ready = Extract<MembersInfo, { state: "ready" }>;
export type Got = { status: number; json: Record<string, unknown> } | null;

/** How many people have access, as the People button last read it (membersCount): this user's key's, for 30 seconds. */
const g = globalThis as unknown as { bopsMembersCount?: { key: string; at: number; count: number } };
const COUNT_MS = 30_000;

/** A change was made: the next count asks Orgo. */
const forgetCount = () => void (g.bopsMembersCount = undefined);

const ok = (body: Answer["body"]): Answer => ({ status: 200, body });
const no = (status: number, code: string, error: string, extra: Omit<MembersRefusal, "code" | "error"> = {}): Answer => ({ status, body: { code, error, ...extra } });
/** The route's words about bot access (no dashes, as WORDS). */
const ACCESS_WORDS = {
  yours: "You always have every bot.",
  noKey: "Orgo doesn't say who this is, so they can't be given bots.",
};
const done = (got: Got) => !!got && got.status >= 200 && got.status < 300;

/* ---------------- Full access ---------------- */

/**
 * Whether Bops puts keys of its own on the bots' computers, which someone with Full access (root there)
 * could read: the apps key and this Mac's tailnet address in /opt/bops/apps.json when the server listens
 * beyond this Mac (BOPS_LISTEN_ALL=1), the executor's key (BOPS_COMPUTER_TOOL=0), Tailscale's auth key,
 * the Orgo key a Bops runner signs in with (the computer's own, for the whole account: runner-install.ts)
 * on a computer that has one.
 */
const keysOnComputers = () => reachableFromComputers() || !computerToolOn() || !!process.env.TAILSCALE_AUTH_KEY || runnerKeys();
/** A computer has a Bops runner, or is getting one, or still has the key Bops gave it (being stopped). */
const runnerKeys = () => Object.values(getState().runners ?? {}).some((x) => x.status === "running" || x.status === "installing" || runnerKeyMade(x));

/**
 * Whether the sheet offers Admin: once this Mac's Bops Cloud says it gives an Admin their role (cloud-caps.ts "roles":
 * before that it goes by entries alone, and an Admin, who's kept none, would see no bot there), "not_yet" until then. A
 * Bops whose state isn't in Bops Cloud (self-hosted, a hosted server) has no Bops Cloud to wait for. Bops Cloud and
 * orgo-web give an Admin their role from orgo-web alone, whatever this Mac says, and a Member with Use its computer is
 * root on the computers all the same; Bops keeps its account keys off the computers of any workspace with someone else
 * in it (othersCanUse), and the sheet says when other keys are there (keysOnComputers). Making someone a Member, or
 * removing them, is never held back.
 */
export async function fullAccessNow(): Promise<FullAccess> {
  if (!stateInCloud()) return "on";
  return (await cloudDoes("roles")) ? "on" : "not_yet";
}

const fullAccessRefused = (now: FullAccess) =>
  now === "off" ? no(409, "FULL_ACCESS_OFF", WORDS.fullAccessOff) : no(409, "FULL_ACCESS_NOT_YET", WORDS.fullAccessNotYet);

/* ---------------- Orgo's answers in the app's words ---------------- */

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
/** A count Orgo sent: a whole number, 0 or more. */
const whole = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
/** An ISO time or Unix seconds, as Unix ms; null when there's none. */
const msOf = (v: unknown) => (typeof v === "number" && v > 0 ? (v < 1e12 ? v * 1000 : v) : typeof v === "string" && !Number.isNaN(Date.parse(v)) ? Date.parse(v) : null);
/** Orgo's role as the app says it: Admin only when orgo-web says "admin"; anything else reads as a Member (a role it doesn't know is never Admin). */
const roleOf = (r: unknown): MemberRole => (r === "admin" ? "admin" : "viewer");

/**
 * Who orgo-web's list says is in a workspace besides the owner (apps-for-members.ts goes by it: an Admin needs no entry
 * to be shown the apps): anyone, a member or an invite still open; and an Admin, joined or invited.
 */
function notePeople(wsId: string, json: Record<string, unknown>) {
  if (!Array.isArray(json.members) || !Array.isArray(json.invites)) return;
  const members = (json.members as OrgoMember[]).filter((m) => !!m && typeof m === "object" && m.role !== "owner");
  const invites = (json.invites as OrgoInvite[]).filter((i) => !!i && typeof i === "object" && (i.status ?? "pending") === "pending");
  notePeopleIn(wsId, { any: members.length > 0 || invites.length > 0, admin: members.some((m) => m.role === "admin") || invites.some((i) => i.role === "admin") });
}

/** The refusals worth counting (bops_member_refused): how often the plan or the guard stops someone. */
const COUNTED = ["UPGRADE_REQUIRED", "SEAT_LIMIT", "PLAN_UNAVAILABLE", "INVITE_RATE_LIMITED", "FULL_ACCESS_OFF", "FULL_ACCESS_NOT_YET"] as const;

function counted(a: Answer) {
  const code = (a.body as Partial<MembersRefusal>).code;
  const known = COUNTED.find((c) => c === code);
  if (known) trackServerEvent("bops_member_refused", { code: known });
  return a;
}

/**
 * Orgo turned a member call down: why, in the app's words, with a code the sheet acts on. Plan refusals
 * are 402 with the plan that has room, as the app's other plan limits are. `invite`: the call was to
 * /invite, which (on an orgo-web before it kept its gate's status) answers 401 for every refusal of its
 * own gate, a view-only key or a database fault too: there only "Invalid API key" means signed out.
 */
export function refusalOf(got: Got, { invite = false, email }: { invite?: boolean; email?: string } = {}): Answer {
  if (!got) return no(502, "UNREACHABLE", WORDS.unreachable);
  const j = got.json && typeof got.json === "object" ? got.json : {};
  const code = str(j.code);
  const said = str(j.error) ?? "";
  const tier = j.upgradeTier ?? j.upgrade_tier;
  const upgrade = tier === "max_bops" ? "max" : tier === "pro_bops" ? "plan" : null;
  if (code === "UPGRADE_REQUIRED" || code === "WORKSPACE_PLAN_REQUIRED") return no(402, "UPGRADE_REQUIRED", WORDS.upgradeRequired, { upgrade: upgrade ?? "plan" });
  if (code === "SEAT_LIMIT") {
    const limit = whole(j.limit);
    const used = whole(j.used);
    return no(402, "SEAT_LIMIT", WORDS.seatLimit, { upgrade, ...(limit !== undefined ? { limit } : {}), ...(used !== undefined ? { used } : {}) });
  }
  if (code === "PLAN_UNAVAILABLE") return no(503, "PLAN_UNAVAILABLE", WORDS.planUnavailableShort);
  if (code === "INVITE_RATE_LIMITED" || got.status === 429) return no(429, "INVITE_RATE_LIMITED", WORDS.rateLimited);
  if (got.status === 401) return !invite || said === "Invalid API key" ? no(401, "SIGNED_OUT", WORDS.rejected, { why: "rejected" }) : no(403, "NOT_OWNER", WORDS.notOwner);
  // Someone the owner made the same as themself: made a Member or removed by the owner alone (or by themself).
  // orgo-web gives the same code to someone who may not manage people at all: told apart by its words.
  if (got.status === 403 && code === "OWNER_ONLY" && /co-owner/i.test(said)) return no(403, "OWNER_ONLY", CO_OWNER_WORDS.lowering);
  if (got.status === 403) return no(403, "NOT_OWNER", WORDS.notOwner);
  if (got.status === 400 && /already a member/i.test(said)) return no(409, "ALREADY_IN", WORDS.alreadyIn(email ?? "That person"));
  if (got.status === 400 && /invite yourself/i.test(said)) return no(400, "SELF", WORDS.self);
  if (got.status === 400 && /valid email/i.test(said)) return no(400, "BAD_EMAIL", WORDS.badEmail);
  if (got.status === 404 && /member not found/i.test(said)) return no(404, "GONE", WORDS.gone);
  return no(502, "ORGO_ERROR", WORDS.orgoError);
}

/** orgo-web's seats (it holds the "bops" workspace to them): undefined when it sent none the app can use. */
function seatsFromOrgo(raw: unknown): MemberSeats | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const s = raw as Record<string, unknown>;
  // Billed by use, orgo-web says plan "usage" (the seats its Orgo plan has); never an Orgo plan's key taken for Free.
  const known = typeof s.plan === "string" && (s.plan === "usage" || Object.hasOwn(BOPS_TIERS, s.plan));
  if ((s.product !== undefined && s.product !== "bops") || !known || typeof s.can_add !== "boolean") return undefined;
  const used = whole(s.used);
  const limit = s.limit === null ? null : whole(s.limit);
  if (used === undefined || limit === undefined) return undefined;
  const caps = s.caps && typeof s.caps === "object" ? (s.caps as Record<string, unknown>) : {};
  return {
    plan: s.plan as BopsTier | "usage",
    canAdd: s.can_add,
    limit,
    used,
    upgrade: s.plan === "usage" ? null : s.upgrade_tier === "pro_bops" ? "plan" : s.upgrade_tier === "max_bops" ? "max" : null,
    caps: { pro_bops: whole(caps.pro_bops) ?? PEOPLE_CAPS.pro_bops, max_bops: whole(caps.max_bops) ?? PEOPLE_CAPS.max_bops },
  };
}

/**
 * The seats in orgo-web's members answer, or why there are none. orgo-web gives its owner `seats` (null
 * with seats_error when it couldn't read the plan); an answer with neither comes from an orgo-web before
 * its plan rule, and the app never stands in for that rule with a guess of its own.
 */
export function seatsOf(json: Record<string, unknown>): { seats: MemberSeats; seatsError?: undefined } | { seats: null; seatsError: SeatsError } {
  if (!("seats" in json) && !("seats_error" in json)) return { seats: null, seatsError: "ORGO_NOT_READY" };
  const seats = seatsFromOrgo(json.seats);
  return seats ? { seats } : { seats: null, seatsError: "PLAN_UNAVAILABLE" };
}

/** Everyone's access to the bots of the Bops workspace whose sheet this is (Workspace.memberAccess). */
const accessMapOf = (wsId: string): MemberAccessMap | undefined => getState().workspaces?.find((w) => w.id === wsId)?.memberAccess;

/**
 * The Bops workspace whose people an Orgo workspace's are, where their bot access is kept and Bops Cloud
 * reads it (the project's bops_ws_id): the one tied to it (Workspace.orgoProjectId), else the default,
 * whose "bops" project findBopsWorkspace falls back to for a workspace with none of its own (an Orgo
 * without per workspace projects, or the move to them undone). Never simply the one open.
 */
const sheetWs = (orgoWorkspace: string) => getState().workspaces?.find((w) => w.orgoProjectId === orgoWorkspace)?.id ?? MAIN_WORKSPACE;

/**
 * Bot access kept for someone Orgo's list (`json`) no longer has, as a member or an invite still
 * waiting, is forgotten: removed or gone on orgo.ai, left on their own, their invite cancelled or used up
 * there. So coming back any way (an orgo.ai invite, a link) never brings their old bots back with them.
 * Someone listed is too, when Orgo says when their membership began (`joined_at`) and their entry was set
 * before it (member-access.ts currentFor): removed and back again while no Mac on this Bops looked. One set
 * with the invite they joined by is tied to that membership now (its `at` the join), so it goes the same
 * way after another. Only entries kept before Orgo was asked (`before`) and still the same ones: one an
 * invite or a change kept meanwhile is newer than the list. Nothing goes when the list doesn't say both
 * who's in and who's invited. Wherever this Mac reads Orgo's list: the sheet, the look at the runners
 * (othersCanUse), and that look's pass over every workspace that keeps any (forgetGoneMembers), so a
 * removal the sheet never saw (on orgo.ai, from a Mac still on v0.0.29, someone leaving) is forgotten
 * without it being opened.
 */
function forgetGone(wsId: string, before: MemberAccessMap | undefined, json: Record<string, unknown>) {
  if (!before || !Object.keys(before).length || !Array.isArray(json.members) || !Array.isArray(json.invites)) return;
  const there = new Set<string>();
  const joined = new Map<string, number>();
  for (const m of json.members as OrgoMember[]) {
    const email = m && typeof m === "object" ? accessKey({ email: str(m.email) }) : null;
    const id = m && typeof m === "object" ? str(m.id) : undefined;
    const since = m && typeof m === "object" && m.role !== "owner" ? timeOf(m.joined_at) : undefined;
    for (const key of [email, id ? `user:${id}` : null])
      if (key) {
        there.add(key);
        if (since !== undefined) joined.set(key, since);
      }
  }
  for (const i of json.invites as OrgoInvite[]) {
    const email = i && typeof i === "object" && (i.status ?? "pending") === "pending" ? emailOf(i.email) : null;
    if (email) there.add(email);
  }
  const now = accessMapOf(wsId);
  for (const [key, access] of Object.entries(before)) {
    if (now?.[key] !== access) continue;
    const since = joined.get(key);
    if (!there.has(key) || !currentFor(access, since)) setMemberAccess(wsId, key, null);
    else if (since !== undefined && access.invite) setMemberAccess(wsId, key, access, { at: since });
  }
}

/**
 * Use its computer as orgo-web keeps it, which its list gives the owner (each member's bopsComputerUse): the copy kept
 * here follows it, so the sheet shows what orgo-web goes by, and an off kept here that orgo-web no longer has (set there,
 * or someone removed on orgo.ai and back) never holds Bops Cloud or this Mac back. Only for a member the list says it of
 * (an orgo-web before it says it of nobody), on an entry kept before Orgo was asked and still the same one (one a change
 * kept meanwhile is newer than the list), and never an entry made for it: someone with no bots kept has no Write.
 */
function followComputer(wsId: string, before: MemberAccessMap | undefined, json: Record<string, unknown>) {
  if (!before || !Array.isArray(json.members)) return;
  const now = accessMapOf(wsId);
  for (const m of json.members as OrgoMember[]) {
    // Never an Admin's: orgo-web says yes for every Admin, and copying it would leave them Use its computer as a Member.
    if (!m || typeof m !== "object" || m.role === "owner" || m.role === "admin" || typeof m.bopsComputerUse !== "boolean") continue;
    const use = m.bopsComputerUse;
    const id = str(m.id);
    for (const key of [accessKey({ email: str(m.email) }), id ? `user:${id}` : null]) {
      const entry = key ? before[key] : undefined;
      if (!key || !entry || now?.[key] !== entry || usesComputer(entry) === use) continue;
      setMemberAccess(wsId, key, { ...entry, computer: use ? "use" : "none" }, { ...(typeof entry.at === "number" ? { at: entry.at } : {}), ...(entry.invite ? { invite: true } : {}) });
    }
  }
}

/**
 * What the sheet shows of an entry: the bots, Your Apps (left out while it isn't set) and Use its computer (left out
 * while off, and always for an invite, which never has it), never when it was set.
 */
const levelsOf = (a: MemberAccess, { invite = false } = {}): MemberAccess => ({
  others: a.others,
  bots: a.bots,
  ...(isAccessLevel(a.apps) ? { apps: a.apps } : {}),
  ...(!invite && usesComputer(a) ? { computer: "use" as const } : {}),
});

/**
 * Orgo's list as the sheet shows it: the user, everyone else by name, and the invites newest first,
 * each with their access to the bots as kept (`access`: none for someone not there), and a member's Use
 * its computer as orgo-web says it, when it does.
 */
export function listOf(json: Record<string, unknown>, workspace: string, access: MemberAccessMap | undefined) {
  const members = (Array.isArray(json.members) ? json.members : []).filter((m): m is OrgoMember => !!m && typeof m === "object");
  const owner = members.find((m) => m.role === "owner");
  const ownerEmail = str(owner?.email);
  const you = { id: str(owner?.id) ?? "", name: str(owner?.alt) ?? ownerEmail ?? "You", ...(ownerEmail ? { email: ownerEmail } : {}) };
  const people: Person[] = members
    .filter((m) => m !== owner && str(m.id))
    .map((m) => {
      const email = str(m.email);
      const id = str(m.id)!;
      const kept = accessOf(access, { email, id });
      // Use its computer as orgo-web keeps it, where its list says (to the owner): what it goes by, over the copy here. An
      // Admin's is theirs whatever it says, and their entry is what they'd have as a Member.
      const shown: MemberAccess = typeof m.bopsComputerUse === "boolean" && m.role !== "admin" ? { ...kept, computer: m.bopsComputerUse ? "use" : "none" } : kept;
      // Keys as orgo-web keeps it, where its list says: an Admin's always on, whatever it says.
      const keys = m.role === "admin" ? true : typeof m.bopsKeys === "boolean" ? m.bopsKeys : undefined;
      return { id, name: str(m.alt) ?? email ?? "Guest", ...(email ? { email } : {}), role: roleOf(m.role), guest: !email, access: levelsOf(shown), ...(keys !== undefined ? { keys } : {}), ...(isCoOwner(m.role, m.coOwner) ? { coOwner: true as const } : {}) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  const now = Date.now();
  const invites = (Array.isArray(json.invites) ? json.invites : [])
    .filter((i): i is OrgoInvite => !!i && typeof i === "object" && !!emailOf((i as OrgoInvite).email) && ((i as OrgoInvite).status ?? "pending") === "pending")
    .map((i) => {
      const expiresAt = msOf(i.expires_at);
      const token = str(i.token);
      const email = emailOf(i.email)!;
      const invite: Invite = {
        email,
        role: roleOf(i.role),
        expiresAt,
        expired: i.expired === true || (expiresAt !== null && expiresAt <= now),
        ...(token ? { link: `${orgoOrigin()}/accept-invite?token=${encodeURIComponent(token)}&project_id=${encodeURIComponent(workspace)}` } : {}),
        access: levelsOf(accessOf(access, { email }), { invite: true }),
      };
      return { invite, at: msOf(i.created_at) ?? expiresAt ?? 0 };
    })
    .sort((a, b) => b.at - a.at)
    .map((x) => x.invite);
  return { you, people, invites };
}

/* ---------------- Reading who has access ---------------- */

/** `workspace`: the Orgo workspace; `wsId`: the Bops workspace whose sheet it is (where bot access is kept). */
type Sheet = { kind: "ready"; workspace: string; wsId: string; info: Ready };
type Loaded = Sheet | { kind: "state"; info: MembersInfo } | { kind: "refused"; answer: Answer };

/**
 * Who has access to the user's "bops" workspace, with the seats. `fresh`: the workspace looked up again,
 * not the id kept from before (for a change: never one that may have gone). A kept id Orgo no longer lets
 * the user into (the workspace deleted or renamed on orgo.ai) is looked up again once.
 */
async function load(key: string, { fresh = false } = {}): Promise<Loaded> {
  // The Bops workspace open, read once: the sheet is for its Orgo workspace's people.
  const ws = getState().workspace;
  let found = await findBopsWorkspace(key, { fresh, wsId: ws });
  for (let again = true; ; again = false) {
    if (found.kind === "none") return { kind: "state", info: { state: "no_computers" } };
    if (found.kind === "denied") return { kind: "state", info: { state: "signed_out", why: "rejected" } };
    if (found.kind === "unreachable") return { kind: "refused", answer: no(502, "UNREACHABLE", WORDS.unreachable) };
    if (found.kind === "error") return { kind: "refused", answer: no(502, "ORGO_ERROR", WORDS.orgoLoadError) };
    const wsId = sheetWs(found.id);
    const before = accessMapOf(wsId);
    const got = (await orgoMembers.list(key, found.id)) as Got;
    if (got && (got.status === 403 || got.status === 404) && found.cached && again) {
      found = await findBopsWorkspace(key, { fresh: true, wsId: ws });
      continue;
    }
    if (!got) return { kind: "refused", answer: no(502, "UNREACHABLE", WORDS.unreachable) };
    if (got.status === 401) return { kind: "state", info: { state: "signed_out", why: "rejected" } };
    if (got.status !== 200) return { kind: "refused", answer: got.status === 403 ? no(403, "NOT_OWNER", WORDS.notOwner) : no(502, "ORGO_ERROR", WORDS.orgoLoadError) };
    const workspace = found.id;
    forgetGone(wsId, before, got.json);
    followComputer(wsId, before, got.json);
    notePeople(wsId, got.json);
    const { you, people, invites } = listOf(got.json, workspace, accessMapOf(wsId));
    // Adding people waits whenever orgo-web didn't give seats it holds the workspace to (seatsOf).
    const { seats, seatsError } = seatsOf(got.json);
    g.bopsMembersCount = { key, at: Date.now(), count: people.length };
    return {
      kind: "ready",
      workspace,
      wsId,
      info: {
        state: "ready",
        wsId,
        orgoUrl: `${orgoOrigin()}/workspaces?project_id=${encodeURIComponent(workspace)}`,
        host: getState().host === "mac" ? "mac" : "orgo",
        fullAccess: await fullAccessNow(),
        keysScope: !stateInCloud() || (await cloudDoes("keys")) ? "on" : "not_yet",
        keysOnComputers: keysOnComputers(),
        you,
        people,
        invites,
        seats,
        ...(seatsError ? { seatsError } : {}),
        // (Its list says what the caller may do there: `can.ownerPowers`, from an orgo-web that keeps co-owners.)
        ...((got.json.can as { ownerPowers?: unknown } | null | undefined)?.ownerPowers === true ? { coOwners: true as const } : {}),
      },
    };
  }
}

/** GET /api/members: who has access, or why the sheet can't say (self-hosted, signed out, no computer yet). */
export async function readMembers(): Promise<Answer> {
  if (!stateInCloud()) return ok({ state: "self_hosted", orgoUrl: `${orgoOrigin()}/workspaces` });
  const key = await loadOrgoKey();
  if (!key) return ok({ state: "signed_out", why: "no_key" });
  const loaded = await load(key);
  return loaded.kind === "refused" ? loaded.answer : ok(loaded.info);
}

/* ---------------- The count on the People button ---------------- */

/**
 * GET /api/members?count=1: how many people have access besides the user (guests too, invites not), from
 * the workspace list's member_count (the user is one of them). Kept 30 seconds for this user's key, so a
 * sign-in or sign-out never shows another account's. `state` when there's no count to show.
 */
export async function membersCount(): Promise<Answer> {
  if (!stateInCloud()) return ok({ state: "self_hosted" });
  const key = await loadOrgoKey();
  if (!key) return ok({ state: "signed_out" });
  const kept = g.bopsMembersCount;
  if (kept?.key === key && Date.now() - kept.at < COUNT_MS) return ok({ count: kept.count });
  const found = await findBopsWorkspace(key, { fresh: true, wsId: getState().workspace });
  if (found.kind !== "found") return ok({ state: found.kind === "none" ? "no_computers" : found.kind === "denied" ? "signed_out" : "unknown" });
  let n = found.memberCount !== undefined ? Math.max(0, found.memberCount - 1) : undefined;
  if (n === undefined) {
    const got = (await orgoMembers.list(key, found.id)) as Got;
    if (!got || got.status !== 200) return ok({ state: "unknown" });
    n = Math.max(0, (Array.isArray(got.json.members) ? got.json.members.length : 1) - 1);
  }
  g.bopsMembersCount = { key, at: Date.now(), count: n };
  return ok({ count: n });
}

/**
 * Whether someone besides the owner can use an Orgo workspace of the user's, as far as Orgo's members
 * list shows it: any other member (View only too, guests too), or an invite still open. A Bops runner
 * signs in with its computer's own key, which is the whole account's, so it's never set up there
 * (runner-install.ts). Orgo also counts a live share link, which this list doesn't show: its own answer
 * when the computer's key is asked for (409 full_access_member) has the last word. Null when Orgo didn't say.
 */
export async function othersCanUse(key: string, projectId: string): Promise<boolean | null> {
  const wsId = sheetWs(projectId);
  const before = accessMapOf(wsId);
  const got = (await orgoMembers.list(key, projectId)) as Got;
  if (!got || got.status !== 200) return null;
  // Bot access kept for anyone it no longer lists goes, and Use its computer follows orgo-web's, as the sheet's read does.
  if (!onRunner()) {
    forgetGone(wsId, before, got.json);
    followComputer(wsId, before, got.json);
    notePeople(wsId, got.json);
  }
  // Who's there, not what they may see of the bots.
  const { people, invites } = listOf(got.json, projectId, undefined);
  return people.length > 0 || invites.some((i) => !i.expired);
}

/**
 * Bot access kept for people Orgo no longer lists, forgotten without the sheet (forgetGone): each
 * workspace that keeps any, with an Orgo workspace of its own, read at the Mac's look at the runners
 * (runner-install.ts, every 10 minutes at most). Someone removed on orgo.ai or from a Mac still on
 * v0.0.29 (its sheet talks to Orgo itself), or who left on their own, so never finds their old bots
 * again when they come back. Use its computer follows orgo-web's on the same read (followComputer). Never on a runner,
 * and never in the way: a list Orgo didn't give changes nothing.
 */
export async function forgetGoneMembers(key: string): Promise<void> {
  if (onRunner()) return;
  for (const w of getState().workspaces ?? []) {
    // One that keeps any access, or has apps (an Admin there needs no entry to be shown them: notePeople).
    if (!w.orgoProjectId || !((w.memberAccess && Object.keys(w.memberAccess).length) || (w.hostedApps && Object.keys(w.hostedApps).length))) continue;
    const wsId = sheetWs(w.orgoProjectId);
    const before = accessMapOf(wsId);
    const got = (await orgoMembers.list(key, w.orgoProjectId).catch(() => null)) as Got;
    if (got?.status !== 200) continue;
    forgetGone(wsId, before, got.json);
    followComputer(wsId, before, got.json);
    notePeople(wsId, got.json);
  }
}

/* ---------------- Changes (from the Bops window only: app/api/members) ---------------- */

/** The signed-in key, where the state is in Bops Cloud. */
async function signedIn(): Promise<{ key: string } | Answer> {
  if (!stateInCloud()) return no(409, "SELF_HOSTED", WORDS.selfHosted);
  const key = await loadOrgoKey();
  return key ? { key } : no(401, "SIGNED_OUT", WORDS.noKey, { why: "no_key" });
}

/** Where a change goes: the Orgo workspace, and the Bops workspace whose sheet it is (where bot access is kept). */
type Where = { workspace: string; wsId: string };

/** The user's "bops" workspace for a change, looked up now (never an id kept from before, never the app's). */
async function workspaceFor(key: string): Promise<Where | Answer> {
  const found = await findBopsWorkspace(key, { fresh: true, wsId: getState().workspace });
  if (found.kind === "found") return { workspace: found.id, wsId: sheetWs(found.id) };
  if (found.kind === "none") return no(409, "NO_COMPUTERS", WORDS.noComputers);
  if (found.kind === "denied") return no(401, "SIGNED_OUT", WORDS.rejected, { why: "rejected" });
  return found.kind === "unreachable" ? no(502, "UNREACHABLE", WORDS.unreachable) : no(502, "ORGO_ERROR", WORDS.orgoError);
}

/** The sheet as Orgo lists it now, for a change that needs to know who's who. */
async function sheetFor(key: string): Promise<Sheet | Answer> {
  const loaded = await load(key, { fresh: true });
  if (loaded.kind === "refused") return loaded.answer;
  if (loaded.kind === "state") return loaded.info.state === "signed_out" ? no(401, "SIGNED_OUT", WORDS.rejected, { why: "rejected" }) : no(409, "NO_COMPUTERS", WORDS.noComputers);
  return loaded;
}

const roleIn = (v: unknown): MemberRole | null => (v === "viewer" || v === "admin" ? v : null);
/** An Orgo user id from the sheet (a UUID): nothing that could change the path or the body's meaning. */
const memberIdIn = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(v) ? v : null);
/** Bot access from the sheet, made safe to keep (cleanAccess): undefined when none was sent, null when it isn't access. */
const accessIn = (v: unknown) => (v === undefined ? undefined : cleanAccess(v));
/** An invite's access: never Use its computer (orgo-web keeps it on a membership, and there's none yet), so "use" is kept as off. */
const inviteAccess = (a: MemberAccess | null | undefined) => (a && a.computer === "use" ? { ...a, computer: "none" as const } : a);
/** The ids of the bots in Bops workspace `wsId`: what Write is counted on (fitComputer). */
const botIdsOf = (wsId: string) => getState().bots.filter((b) => workspaceOf(b) === wsId).map((b) => b.id);

/**
 * Use its computer on or off for a member, in orgo-web (MEMBER_COMPUTER_ROUTE), with the owner's key: null once orgo-web
 * took it, else why not in the app's words. Taken only when its answer says the value it now keeps is this one. One
 * that can't keep it yet (a database without its column, 503 COMPUTER_USE_UNAVAILABLE; an orgo-web before it, which
 * wants a role, 400; or an answer without the value) is "not yet"; "Member not found" is someone no longer there.
 */
export async function computerInOrgo(key: string, workspace: string, memberId: string, use: boolean): Promise<Answer | null> {
  const got = (await orgoMembers.setComputer(key, workspace, memberId, use)) as Got;
  const said = str(got?.json?.error) ?? "";
  const code = str(got?.json?.code);
  if (!got) return no(502, "COMPUTER_UNCHANGED", WORDS.computerUnreachable);
  if (done(got)) {
    const kept = got.json?.[MEMBER_COMPUTER_ROUTE.field];
    return kept === use ? null : typeof kept === "boolean" ? no(502, "COMPUTER_UNCHANGED", WORDS.computerUnchanged) : no(503, "COMPUTER_NOT_READY", WORDS.computerNotReady);
  }
  if (got.status === 401) return no(401, "SIGNED_OUT", WORDS.rejected, { why: "rejected" });
  if (got.status === 403) return no(403, "NOT_OWNER", WORDS.notOwner);
  if (got.status === 404 && /member not found/i.test(said)) return no(404, "GONE", WORDS.gone);
  if (got.status === 400 && code === "owner_always") return no(400, "SELF", ACCESS_WORDS.yours);
  if (got.status === 400 || (got.status === 503 && code === "COMPUTER_USE_UNAVAILABLE")) return no(503, "COMPUTER_NOT_READY", WORDS.computerNotReady);
  return no(502, "COMPUTER_UNCHANGED", WORDS.computerUnchanged);
}

/**
 * Keys on or off for a member, in orgo-web (MEMBER_KEYS_ROUTE), with the caller's own key (the owner's, or an Admin's from
 * their Bops: lib/server/shared-people.ts): null once orgo-web took it (its answer says the value it now keeps is this
 * one), else why not in the app's words. One that can't keep it yet (503 KEYS_UNAVAILABLE; an orgo-web before it, which
 * wants a role, 400; or an answer without the value) is KEYS_NOT_READY: "Keys can't be given yet". orgo-web's other
 * refusals: a workspace that isn't Bops' (409 KEYS_BOPS_ONLY), a share link's guest (409 KEYS_GUEST), an Admin (409
 * admin_always: theirs always) and the owner (400 owner_always); the sheet sends neither of the last two.
 */
export async function keysInOrgo(key: string, workspace: string, memberId: string, on: boolean): Promise<Answer | null> {
  const got = (await orgoMembers.setKeys(key, workspace, memberId, on)) as Got;
  const said = str(got?.json?.error) ?? "";
  const code = str(got?.json?.code);
  if (!got) return no(502, "KEYS_UNCHANGED", KEYS_WORDS.unreachable);
  if (done(got)) {
    const kept = got.json?.[MEMBER_KEYS_ROUTE.field];
    return kept === on ? null : typeof kept === "boolean" ? no(502, "KEYS_UNCHANGED", KEYS_WORDS.unchanged) : no(503, "KEYS_NOT_READY", KEYS_WORDS.notReady);
  }
  if (got.status === 401) return no(401, "SIGNED_OUT", WORDS.rejected, { why: "rejected" });
  if (got.status === 403) return no(403, "NOT_OWNER", WORDS.notOwner);
  if (got.status === 404 && /member not found/i.test(said)) return no(404, "GONE", WORDS.gone);
  if (got.status === 409 && code === "KEYS_GUEST") return no(409, "KEYS_GUEST", KEYS_WORDS.guest);
  if (got.status === 409 && code === "KEYS_BOPS_ONLY") return no(409, "KEYS_BOPS_ONLY", KEYS_WORDS.bopsOnly);
  if (got.status === 409 && code === "admin_always") return no(409, "ADMIN_HAS_ALL", KEYS_WORDS.admin);
  if (got.status === 400 && code === "owner_always") return no(400, "SELF", KEYS_WORDS.owner);
  if (got.status === 400 || (got.status === 503 && code === "KEYS_UNAVAILABLE")) return no(503, "KEYS_NOT_READY", KEYS_WORDS.notReady);
  return no(502, "KEYS_UNCHANGED", KEYS_WORDS.unchanged);
}

/**
 * PATCH /api/members {memberId, keys}: give a Member Keys, or take it away (orgo-web keeps it: keysInOrgo). Never the
 * owner (who always has it), never an Admin (who always has it too: ADMIN_HAS_ALL), and on its own: nothing else rides along.
 */
async function changeKeys(body: { memberId?: unknown; keys?: unknown }): Promise<Answer> {
  const who = await signedIn();
  if ("status" in who) return who;
  const memberId = memberIdIn(body.memberId);
  if (!memberId || typeof body.keys !== "boolean") return no(400, "BAD_REQUEST", WORDS.whatToSend);
  const sheet = await sheetFor(who.key);
  if ("status" in sheet) return sheet;
  if (sheet.info.you.id === memberId) return no(400, "SELF", ACCESS_WORDS.yours);
  const person = sheet.info.people.find((p) => p.id === memberId);
  if (!person) return no(404, "GONE", WORDS.gone);
  if (person.role === "admin") return no(409, "ADMIN_HAS_ALL", KEYS_WORDS.admin);
  // A share link's guest never gets it (orgo-web refuses it too); taking it away still goes.
  if (person.guest && body.keys) return no(409, "KEYS_GUEST", KEYS_WORDS.guest);
  const refused = await keysInOrgo(who.key, sheet.workspace, memberId, body.keys);
  return refused ?? ok({ ok: true });
}

/**
 * "Same as owner" on or off for an Admin, in orgo-web (MEMBER_CO_OWNER_ROUTE), with the owner's key: null once orgo-web
 * took it (its answer says the value it now keeps is this one), else why not in the app's words. SESSION_REQUIRED: it takes
 * this only from the owner signed in on orgo.ai, never from a key, so the words say where to change it.
 */
export async function coOwnerInOrgo(key: string, workspace: string, memberId: string, on: boolean): Promise<Answer | null> {
  const got = (await orgoMembers.setCoOwner(key, workspace, memberId, on)) as Got;
  const said = str(got?.json?.error) ?? "";
  const code = str(got?.json?.code);
  if (!got) return no(502, "CO_OWNER_UNCHANGED", CO_OWNER_WORDS.unreachable);
  if (done(got)) {
    const kept = got.json?.[MEMBER_CO_OWNER_ROUTE.field];
    return kept === on ? null : typeof kept === "boolean" ? no(502, "CO_OWNER_UNCHANGED", CO_OWNER_WORDS.unchanged) : no(503, "CO_OWNER_NOT_READY", CO_OWNER_WORDS.notReady);
  }
  if (got.status === 401) return no(401, "SIGNED_OUT", WORDS.rejected, { why: "rejected" });
  if (got.status === 403 && code === "SESSION_REQUIRED") return no(409, "SESSION_REQUIRED", CO_OWNER_WORDS.session);
  if (got.status === 403) return no(403, "NOT_OWNER", CO_OWNER_WORDS.ownerOnly);
  if (got.status === 404 && /member not found/i.test(said)) return no(404, "GONE", WORDS.gone);
  if (got.status === 409 && code === "CO_OWNER_NEEDS_ADMIN") return no(409, "CO_OWNER_NEEDS_ADMIN", CO_OWNER_WORDS.needsAdmin);
  if (got.status === 409 && code === "CO_OWNER_GUEST") return no(409, "CO_OWNER_GUEST", CO_OWNER_WORDS.guest);
  // (An orgo-web from before it wants a role: 400.)
  if (got.status === 400 || (got.status === 503 && code === "CO_OWNER_UNAVAILABLE")) return no(503, "CO_OWNER_NOT_READY", CO_OWNER_WORDS.notReady);
  return no(502, "CO_OWNER_UNCHANGED", CO_OWNER_WORDS.unchanged);
}

/**
 * PATCH /api/members {memberId, coOwner}: make an Admin the same as the owner here, or a plain Admin again (orgo-web keeps
 * it: coOwnerInOrgo). The owner's own sheet alone, and on its own: nothing else rides along. Never someone who isn't an Admin.
 */
async function changeCoOwner(body: { memberId?: unknown; coOwner?: unknown }): Promise<Answer> {
  const who = await signedIn();
  if ("status" in who) return who;
  const memberId = memberIdIn(body.memberId);
  if (!memberId || typeof body.coOwner !== "boolean") return no(400, "BAD_REQUEST", WORDS.whatToSend);
  const sheet = await sheetFor(who.key);
  if ("status" in sheet) return sheet;
  if (sheet.info.you.id === memberId) return no(400, "SELF", ACCESS_WORDS.yours);
  const person = sheet.info.people.find((p) => p.id === memberId);
  if (!person) return no(404, "GONE", WORDS.gone);
  if (body.coOwner && person.role !== "admin") return no(409, "CO_OWNER_NEEDS_ADMIN", CO_OWNER_WORDS.needsAdmin);
  if (body.coOwner && person.guest) return no(409, "CO_OWNER_GUEST", CO_OWNER_WORDS.guest);
  const refused = await coOwnerInOrgo(who.key, sheet.workspace, memberId, body.coOwner);
  if (refused) return refused;
  return ok({ ok: true });
}

/**
 * The bots an invite still waiting gives (the team chart's Make it theirs, and its Undo), without sending it again:
 * kept by its email as the invite's, from when that access was first kept (member-access.ts currentFor), so it
 * counts only for the membership the invite begins. Only an invite Orgo lists as waiting now.
 */
async function changeInviteAccess(body: { invite?: unknown; access?: unknown; role?: unknown }): Promise<Answer> {
  const who = await signedIn();
  if ("status" in who) return who;
  const email = emailOf(body.invite);
  const role = body.role === undefined ? undefined : roleIn(body.role);
  const access = inviteAccess(accessIn(body.access));
  if (!email || role === null || (access === undefined && !role)) return no(400, "BAD_REQUEST", WORDS.whatToSend);
  if (access === null) return no(400, "BAD_ACCESS", WORDS.whatToSend);
  const full = role === "admin" ? await fullAccessNow() : "on";
  if (full !== "on") return counted(fullAccessRefused(full));
  const sheet = await sheetFor(who.key);
  if ("status" in sheet) return sheet;
  const waiting = sheet.info.invites.find((i) => i.email === email);
  if (!waiting) return no(404, "GONE", WORDS.gone);
  // Its role, without sending it again (orgo-web keeps it on the invite, and it carries over as they join). An orgo-web
  // before that route can't (405, or a 404 with no code of the route's): the sheet says to resend it with the role.
  // The route's own 404s: INVITE_NOT_FOUND (accepted or cancelled since the sheet's read) is an invite that's gone,
  // and "Project not found" a refusal like any.
  if (role) {
    const got = (await orgoMembers.setInviteRole(who.key, sheet.workspace, email, role)) as Got;
    if (!done(got)) {
      const code = str(got?.json?.code);
      const said = str(got?.json?.error);
      if (got?.status === 404 && (code === "INVITE_NOT_FOUND" || /invite not found/i.test(said ?? ""))) return no(404, "GONE", WORDS.gone);
      if (got && (got.status === 405 || (got.status === 404 && !code && !/project not found/i.test(said ?? "")))) return no(409, "INVITE_ROLE_NOT_READY", ADMIN_WORDS.inviteRoleNotReady);
      return counted(refusalOf(got, { invite: true, email }));
    }
    trackServerEvent("bops_member_access_changed", { to_role: role });
  }
  const key = accessKey({ email })!;
  const had = accessMapOf(sheet.wsId)?.[key];
  // An Admin's invite made a Member with no bots sent, and nothing kept for it (an Admin's invite keeps none): Read on
  // every bot, as a new invite starts, the same as a joined Admin made a Member.
  if (access === undefined && role === "viewer" && waiting.role === "admin" && !had) {
    setMemberAccess(sheet.wsId, key, inviteDefault(botIdsOf(sheet.wsId)), { invite: true });
    return ok({ ok: true });
  }
  if (access === undefined) return ok({ ok: true });
  setMemberAccess(sheet.wsId, key, access, { invite: true, ...(typeof had?.at === "number" ? { at: had.at } : {}) });
  return ok({ ok: true });
}

/**
 * POST /api/members {email, role, access?}: invite someone, or send their invite again (with the role
 * asked for now). Its link comes back only when Orgo couldn't email it, for the user to send themselves.
 * `access`, to this workspace's bots, is kept once Orgo has the invite. Sent again without it, what was
 * kept stays; a new invite without it keeps nothing, so they see no bot.
 */
export async function invite(body: { email?: unknown; role?: unknown; access?: unknown }): Promise<Answer> {
  const who = await signedIn();
  if ("status" in who) return who;
  const email = emailOf(body.email);
  const role = roleIn(body.role);
  const access = inviteAccess(accessIn(body.access));
  if (!email) return no(400, "BAD_EMAIL", WORDS.badEmail);
  if (!role) return no(400, "BAD_ROLE", WORDS.whatToSend);
  if (access === null) return no(400, "BAD_ACCESS", WORDS.whatToSend);
  const full = role === "admin" ? await fullAccessNow() : "on";
  if (full !== "on") return counted(fullAccessRefused(full));
  const sheet = await sheetFor(who.key);
  if ("status" in sheet) return sheet;
  const { info, workspace, wsId } = sheet;
  if (info.you.email?.toLowerCase() === email) return no(400, "SELF", WORDS.self);
  if (info.people.some((p) => p.email?.toLowerCase() === email)) return no(409, "ALREADY_IN", WORDS.alreadyIn(email));
  const waiting = info.invites.find((i) => i.email === email);
  // Only orgo-web's own seats let anyone in, a resend too: it holds the workspace to the plan, and Bops never
  // stands in for that. None at all is an orgo-web before that rule; none it could read, a plan to read again.
  if (!info.seats)
    return info.seatsError === "ORGO_NOT_READY" ? no(503, "ORGO_NOT_READY", WORDS.orgoNotReadyShort) : counted(no(503, "PLAN_UNAVAILABLE", WORDS.planUnavailableShort));
  const got = (await orgoMembers.invite(who.key, workspace, email, role)) as Got;
  if (!done(got)) return counted(refusalOf(got, { invite: true, email }));
  forgetCount();
  const key = accessKey({ email })!;
  // Set with the invite (member-access.ts currentFor): theirs from the membership it begins. Sent again
  // without access, what was kept is the new invite's (Orgo's 7 days start again).
  const had = accessMapOf(wsId)?.[key];
  if (access) setMemberAccess(wsId, key, access, { invite: true });
  else if (!waiting) setMemberAccess(wsId, key, null);
  else if (had) setMemberAccess(wsId, key, had, { invite: true, at: Date.now() });
  const sent = got!.json.email_sent !== false;
  const link = str(got!.json.accept_url);
  trackServerEvent("bops_member_invited", { role, resend: !!waiting, delivered: sent });
  return ok({ email, role, emailSent: sent, ...(!sent && link && /^https?:\/\//.test(link) ? { link } : {}) });
}

/**
 * PATCH /api/members {memberId, role?, access?}: change what someone can do, either or both. `role`, on
 * the bots' computers: View only always, Full access when it's on. `access`, to this workspace's bots:
 * kept under the key of the member as Orgo lists them now (their email, or a guest's user id), never one
 * the window sent, and only once Orgo took the role, when there's one, and Use its computer when it changes
 * (computerInOrgo: turned down, nothing of `access` is kept, except an off orgo-web can't keep yet, kept here all the
 * same). A role with a change to Use its computer is refused: the window sends them apart. {invite, access} (no memberId): an invite still
 * waiting gets these bots without being sent again (changeInviteAccess).
 */
export async function changeAccess(body: { memberId?: unknown; role?: unknown; access?: unknown; invite?: unknown; keys?: unknown; coOwner?: unknown }): Promise<Answer> {
  // (Same as owner, on its own: changeCoOwner.)
  if (body.coOwner !== undefined)
    return body.role === undefined && body.access === undefined && body.invite === undefined && body.keys === undefined ? changeCoOwner(body) : no(400, "BAD_REQUEST", WORDS.whatToSend);
  // (A waiting invite: its bots, or its role, without sending it again: changeInviteAccess.)
  if (body.invite !== undefined && body.memberId === undefined) return changeInviteAccess(body);
  // (Keys, on its own: changeKeys.)
  if (body.keys !== undefined) return body.role === undefined && body.access === undefined ? changeKeys(body) : no(400, "BAD_REQUEST", WORDS.whatToSend);
  const who = await signedIn();
  if ("status" in who) return who;
  const memberId = memberIdIn(body.memberId);
  const role = body.role === undefined ? undefined : roleIn(body.role);
  const access = accessIn(body.access);
  if (!memberId || role === null || (!role && access === undefined)) return no(400, "BAD_REQUEST", WORDS.whatToSend);
  if (access === null) return no(400, "BAD_ACCESS", WORDS.whatToSend);
  const full = role === "admin" ? await fullAccessNow() : "on";
  if (full !== "on") return counted(fullAccessRefused(full));
  let where: Where;
  let keys: { key: string; idKey?: string } | undefined;
  // Their entry kept now, and Use its computer as it is now: orgo-web's, as the sheet shows it (listOf), else the copy here.
  let had: MemberAccess | undefined;
  let hadUse = false;
  // An Admin made a Member: what they had as a Member before (their entry, kept while they were an Admin).
  let demoting: { person: Person; key: string } | undefined;
  if (access || role === "viewer") {
    const sheet = await sheetFor(who.key);
    if ("status" in sheet) return sheet;
    if (sheet.info.you.id === memberId) return no(400, "SELF", ACCESS_WORDS.yours);
    const person = sheet.info.people.find((p) => p.id === memberId);
    if (!person) return no(404, "GONE", WORDS.gone);
    const key = accessKey(person);
    if (!key) return no(400, "NO_ACCESS_KEY", ACCESS_WORDS.noKey);
    where = sheet;
    keys = { key, ...(key !== `user:${person.id}` ? { idKey: `user:${person.id}` } : {}) };
    had = accessOf(accessMapOf(sheet.wsId), person);
    hadUse = person.role === "admin" ? usesComputer(had) : usesComputer(person.access);
    if (role === "viewer" && person.role === "admin") demoting = { person, key };
    if (!access) keys = undefined;
  } else {
    const found = await workspaceFor(who.key);
    if ("status" in found) return found;
    where = found;
  }
  // Use its computer as it will be, decided before anything is sent: a role and a change to it in one request is refused
  // (the window sends them apart), so a role Orgo took never stands with an access change it then turned down.
  let next: MemberAccess | undefined;
  let use: boolean | undefined;
  if (access && keys) {
    // Use its computer as sent, else as it is now (off kept as off), and off once there's no Write left (it comes with Write).
    const computer = isComputerUse(access.computer) ? access.computer : hadUse ? "use" : isComputerUse(had?.computer) ? "none" : undefined;
    next = fitComputer({ ...access, ...(computer ? { computer } : {}) }, botIdsOf(where.wsId));
    use = next.computer === undefined || (next.computer === "use") === hadUse ? undefined : next.computer === "use";
    if (role && use !== undefined) return no(400, "BAD_REQUEST", WORDS.whatToSend);
  }
  if (role) {
    const got = (await orgoMembers.setRole(who.key, where.workspace, memberId, role === "viewer" ? "member" : "admin")) as Got;
    if (!done(got)) return counted(refusalOf(got));
    trackServerEvent("bops_member_access_changed", { to_role: role });
  }
  // Made a Member: exactly what they had as one before they were an Admin (their entry, never more). Someone with none
  // for this membership (made an Admin on orgo.ai) starts at Read on every bot, as an invite does. Use its computer only
  // when that entry says so: orgo-web kept saying yes while they were an Admin, so it's turned off there unless it did.
  if (demoting && !next) {
    const wsId = where.wsId;
    // (One from an earlier membership is gone already: the sheet's read just now forgot it, forgetGone.)
    const current = accessMapOf(wsId)?.[demoting.key];
    const member = current ?? { ...inviteDefault(botIdsOf(wsId)), computer: "none" as const };
    if (!usesComputer(member)) {
      const refused = await computerInOrgo(who.key, where.workspace, memberId, false);
      if (refused) console.warn(`[members] made a member, Use its computer stays as orgo-web had it: ${"code" in refused.body ? refused.body.code : refused.status}`);
      setMemberAccess(wsId, demoting.key, { ...member, computer: "none" }, current ? { ...(typeof current.at === "number" ? { at: current.at } : {}), ...(current.invite ? { invite: true } : {}) } : {});
    }
  }
  if (next && keys) {
    if (use !== undefined) {
      const refused = await computerInOrgo(who.key, where.workspace, memberId, use);
      // Off where orgo-web can't keep it yet (a database without its column, an orgo-web before it): Bops Cloud then goes
      // by the copy here, so off is kept here all the same. Only ever off: on waits for orgo-web.
      if (refused && !(use === false && "code" in refused.body && refused.body.code === "COMPUTER_NOT_READY")) return refused;
    }
    setMemberAccess(where.wsId, keys.key, next);
    // Kept by their email from now on: an entry from when Orgo listed them by id alone never shows through.
    if (keys.idKey) setMemberAccess(where.wsId, keys.idKey, null);
  }
  return ok({ ok: true });
}

/**
 * Where bot access may be kept, to forget it once someone is removed or their invite is cancelled: a
 * member's under their user id and their email as Orgo lists them now; an invite's under its email,
 * unless Orgo lists a member with that email (they joined, by the invite or a link, and it's theirs now).
 * Orgo is asked only when there's something kept to forget, and a list it doesn't give never holds the
 * change back: a member's email entry then stays until the sheet reads who's there (forgetGone), and an
 * invite's goes.
 */
async function accessKeysOf(key: string, where: Where, who: { memberId: string } | { email: string }): Promise<string[]> {
  const kept = accessMapOf(where.wsId);
  if (!kept || !("email" in who ? Object.hasOwn(kept, who.email) : Object.keys(kept).length)) return [];
  const got = (await orgoMembers.list(key, where.workspace)) as Got;
  const members = (got?.status === 200 && Array.isArray(got.json.members) ? (got.json.members as unknown[]) : []).filter((x): x is OrgoMember => !!x && typeof x === "object");
  if ("email" in who) return members.some((m) => accessKey({ email: str(m.email) }) === who.email) ? [] : [who.email];
  const m = members.find((x) => str(x.id) === who.memberId);
  const email = m ? accessKey({ email: str(m.email) }) : null;
  return [`user:${who.memberId}`, ...(email && email !== `user:${who.memberId}` ? [email] : [])];
}

/** DELETE /api/members {memberId}: take someone's access away; {email}: cancel their invite. Their bot access goes too. */
export async function removeOrCancel(body: { memberId?: unknown; email?: unknown }): Promise<Answer> {
  const who = await signedIn();
  if ("status" in who) return who;
  const memberId = memberIdIn(body.memberId);
  const email = body.memberId === undefined ? emailOf(body.email) : null;
  if (!memberId && !email) return no(400, "BAD_REQUEST", WORDS.whatToSend);
  const where = await workspaceFor(who.key);
  if ("status" in where) return where;
  const cancelling = !memberId;
  // Their access to the bots goes with them: an invite's is kept by its email.
  const keys = await accessKeysOf(who.key, where, cancelling ? { email: accessKey({ email })! } : { memberId });
  const got = (cancelling ? await orgoMembers.revoke(who.key, where.workspace, email!) : await orgoMembers.remove(who.key, where.workspace, memberId)) as Got;
  if (!done(got)) return refusalOf(got, { invite: cancelling });
  for (const k of keys) setMemberAccess(where.wsId, k, null);
  forgetCount();
  trackServerEvent("bops_member_removed", { invite: cancelling });
  return ok({ ok: true });
}
