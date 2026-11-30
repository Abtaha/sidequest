import {
  and,
  asc,
  eq,
  ilike,
  inArray,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { friendships, profiles, user } from "../db/schema";
import { lock, type Database, type Store } from "./storage";
import { DomainError } from "./types";

const { firstId, secondId, requestedBy, accepted } = friendships;
const member = (id: string) => or(eq(firstId, id), eq(secondId, id));
const other = (row: typeof friendships.$inferSelect, id: string) =>
  row.firstId === id ? row.secondId : row.firstId;
export const friendActions = [
  "request",
  "accept",
  "decline",
  "cancel",
  "remove",
  "block",
  "unblock",
] as const;
type FriendAction = (typeof friendActions)[number];

export async function applyProfilePrivacy(
  tx: Store,
  id: string,
  discoverable: boolean,
  blocked?: string[],
) {
  if (!discoverable)
    await tx
      .delete(friendships)
      .where(and(member(id), eq(accepted, false), ne(requestedBy, id)));
  if (blocked?.length)
    await tx
      .delete(friendships)
      .where(
        or(
          and(eq(firstId, id), inArray(secondId, blocked)),
          and(eq(secondId, id), inArray(firstId, blocked)),
        ),
      );
}

export async function connections(db: Database, id: string) {
  const [[own], rows] = await Promise.all([
    db.select().from(profiles).where(eq(profiles.userId, id)),
    db.select().from(friendships).where(member(id)),
  ]);
  const blockedIds = new Set(own?.blockedUsers ?? []);
  const ids = [
    ...new Set([...rows.map((row) => other(row, id)), ...blockedIds]),
  ];
  const result = {
    friends: [] as { id: string; name: string; canPlan: boolean }[],
    incoming: [] as { id: string; name: string }[],
    outgoing: [] as { id: string; name: string }[],
    blocked: [] as { id: string; name: string }[],
  };
  if (!ids.length) return result;
  const users = await db
    .select({ id: user.id, name: user.name, profile: profiles })
    .from(user)
    .leftJoin(profiles, eq(profiles.userId, user.id))
    .where(inArray(user.id, ids))
    .orderBy(asc(user.name), asc(user.id));
  const relationships = new Map(rows.map((row) => [other(row, id), row]));
  for (const target of users) {
    const contact = { id: target.id, name: target.name };
    if (blockedIds.has(target.id)) {
      result.blocked.push(contact);
      continue;
    }
    if (!target.profile || target.profile.blockedUsers.includes(id)) continue;
    const relation = relationships.get(target.id);
    if (relation?.accepted)
      result.friends.push({
        ...contact,
        canPlan: Boolean(
          own?.sharing &&
          target.profile.sharing &&
          !own.constraints.excludedUsers?.includes(target.id) &&
          !target.profile.constraints.excludedUsers?.includes(id),
        ),
      });
    else if (relation?.requestedBy === id) {
      if (target.profile.discoverable) result.outgoing.push(contact);
    } else if (relation) result.incoming.push(contact);
  }
  return result;
}

export async function friendDirectory(db: Database, id: string, query: string) {
  const [own] = await db.select().from(profiles).where(eq(profiles.userId, id));
  if (!own) return [];
  const escaped = query.replace(/[\\%_]/gu, (character) => `\\${character}`);
  return db
    .select({ id: user.id, name: user.name })
    .from(profiles)
    .innerJoin(user, eq(user.id, profiles.userId))
    .where(
      and(
        ne(user.id, id),
        eq(profiles.discoverable, true),
        sql`not (${profiles.blockedUsers} @> ${JSON.stringify([id])}::jsonb)`,
        own.blockedUsers.length
          ? notInArray(user.id, own.blockedUsers)
          : undefined,
        notExists(
          db
            .select({ id: firstId })
            .from(friendships)
            .where(
              or(
                and(eq(firstId, id), eq(secondId, user.id)),
                and(eq(secondId, id), eq(firstId, user.id)),
              ),
            ),
        ),
        escaped ? ilike(user.name, `%${escaped}%`) : undefined,
      ),
    )
    .orderBy(asc(user.name), asc(user.id))
    .limit(50);
}

export async function changeFriendship(
  db: Database,
  id: string,
  targetId: string,
  action: FriendAction,
) {
  if (id === targetId)
    throw new DomainError("BAD_REQUEST", "Choose another person");
  return db.transaction(async (tx) => {
    const [first, second] = [id, targetId].sort();
    await lock(tx, `profile:${first}`);
    await lock(tx, `profile:${second}`);
    const pair = and(eq(firstId, first!), eq(secondId, second!));
    const people = await tx
      .select()
      .from(profiles)
      .where(inArray(profiles.userId, [id, targetId]));
    const own = people.find((profile) => profile.userId === id);
    const target = people.find((profile) => profile.userId === targetId);
    if (!own)
      throw new DomainError("PRECONDITION_FAILED", "Set up your profile first");
    const [relation] = await tx.select().from(friendships).where(pair);
    const blocked = own.blockedUsers.includes(targetId);
    if (action === "unblock") {
      if (blocked)
        await tx
          .update(profiles)
          .set({
            blockedUsers: own.blockedUsers.filter(
              (userId) => userId !== targetId,
            ),
            updatedAt: new Date(),
          })
          .where(eq(profiles.userId, id));
      return blocked;
    }
    const publiclyVisible =
      target?.discoverable && !blocked && !target.blockedUsers.includes(id);
    if (action === "block") {
      if (blocked) return false;
      if (!target || (!relation && !publiclyVisible))
        throw new DomainError("NOT_FOUND", "Person unavailable");
      if (own.blockedUsers.length >= 100)
        throw new DomainError(
          "PRECONDITION_FAILED",
          "Your blocked list is full",
        );
      await tx
        .update(profiles)
        .set({
          blockedUsers: [...own.blockedUsers, targetId],
          updatedAt: new Date(),
        })
        .where(eq(profiles.userId, id));
      await tx.delete(friendships).where(pair);
      return true;
    }
    if (action === "request") {
      if (!publiclyVisible)
        throw new DomainError("NOT_FOUND", "Person unavailable");
      if (relation) return false;
      await tx
        .insert(friendships)
        .values({ firstId: first!, secondId: second!, requestedBy: id });
      return true;
    }
    if (action === "accept") {
      if (
        !target ||
        blocked ||
        target.blockedUsers.includes(id) ||
        !relation ||
        relation.requestedBy === id
      )
        throw new DomainError("NOT_FOUND", "Friend request unavailable");
      if (!relation.accepted)
        await tx.update(friendships).set({ accepted: true }).where(pair);
      return !relation.accepted;
    }
    if (!relation) return false;
    if (
      (action === "remove" && relation.accepted) ||
      (!relation.accepted &&
        ((action === "cancel" && relation.requestedBy === id) ||
          (action === "decline" && relation.requestedBy !== id)))
    ) {
      await tx.delete(friendships).where(pair);
      return true;
    }
    return false;
  });
}
