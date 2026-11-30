"use client";

import { useDeferredValue, useState } from "react";
import { api, type RouterInputs } from "@/trpc/react";
import { Button } from "@/components/ui/button";

const tabs = ["Discover", "Friends", "Requests", "Blocked"] as const;
type Tab = (typeof tabs)[number];
type Action = RouterInputs["people"]["changeConnection"]["action"];
type Contact = { id: string; name: string; canPlan?: boolean };
export type FriendCommand = {
  action: "request" | "remove" | "block";
  name: string;
};

const actions = {
  request: ["Add friend", "Friend request sent."],
  accept: ["Accept", "Friend request accepted."],
  decline: ["Decline", "Friend request declined."],
  cancel: ["Cancel request", "Friend request cancelled."],
  remove: ["Remove friend", "Friend removed."],
  block: ["Block", "Person blocked."],
  unblock: ["Unblock", "Person unblocked."],
} satisfies Record<Action, [string, string]>;

export function readFriendCommand(input: string): FriendCommand | undefined {
  const text = input.trim().replace(/[.!?]+$/u, "");
  const name = (value: string | undefined) =>
    value
      ?.trim()
      .replace(/^["“]|["”]$/gu, "")
      .trim();
  const add = name(
    /^(?:add (?:friend )?(.+?) as (?:a |my )?friend|add friend (.+)|send (?:a )?friend request to (.+))$/iu
      .exec(text)
      ?.slice(1)
      .find(Boolean),
  );
  if (add && add.length <= 100) return { action: "request", name: add };
  const removed = name(
    /^(?:remove (.+?) (?:from (?:my )?friends|as (?:a |my )?friend)|remove friend (.+)|unfriend (.+))$/iu
      .exec(text)
      ?.slice(1)
      .find(Boolean),
  );
  if (removed && removed.length <= 100)
    return { action: "remove", name: removed };
  const blocked = name(
    /^block (?:(?:user|friend) )?([\p{L}][\p{L}\p{M} .’'-]{0,99})$/iu.exec(
      text,
    )?.[1],
  );
  if (
    blocked &&
    !/^(?:out|off|my|time|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/iu.test(
      blocked,
    )
  )
    return { action: "block", name: blocked };
}

export function FriendsPanel({
  onInvite,
  busy,
  matchable,
  command,
}: {
  onInvite?: (id: string, name: string) => void;
  busy?: boolean;
  matchable?: ReadonlySet<string>;
  command?: FriendCommand;
}) {
  const utils = api.useUtils();
  const [tab, setTab] = useState<Tab>("Discover");
  const [search, setSearch] = useState(command?.name ?? "");
  const query = useDeferredValue(search.trim());
  const directory = api.people.directory.useQuery(
    { query },
    {
      enabled: tab === "Discover" && command?.action !== "remove",
      staleTime: 0,
    },
  );
  const connections = api.people.connections.useQuery(undefined, {
    staleTime: 0,
    refetchInterval: 10_000,
  });
  const change = api.people.changeConnection.useMutation();
  const [status, setStatus] = useState("");
  const [error, setError] = useState<string>();
  const visible = (people: Contact[]) =>
    people.filter((person) =>
      person.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()),
    );
  const data = connections.data;
  const directoryContacts = directory.data ?? [];
  const lookupEnabled = tab === "Discover" && command?.action !== "remove";
  const loading =
    connections.isPending || (lookupEnabled && directory.isPending);
  const failure =
    error ??
    connections.error?.message ??
    (lookupEnabled ? directory.error?.message : undefined);

  async function apply(person: Contact, action: Action) {
    if (
      action === "block" &&
      !window.confirm(
        `Block ${person.name}? Any friendship or pending request between you will be removed.`,
      )
    )
      return;
    setStatus("");
    setError(undefined);
    try {
      await change.mutateAsync({ personId: person.id, action });
      await Promise.all([
        utils.people.invalidate(),
        utils.profile.invalidate(),
      ]);
      setStatus(actions[action][1]);
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "Could not update this connection.",
      );
    }
  }

  const groups = command
    ? [
        {
          label: "",
          people:
            command.action === "remove"
              ? (data?.friends ?? [])
              : command.action === "request"
                ? directoryContacts
                : [
                    ...(data?.friends ?? []),
                    ...(data?.incoming ?? []),
                    ...(data?.outgoing ?? []),
                    ...directoryContacts,
                  ],
          actions: [command.action] as Action[],
        },
      ]
    : tab === "Requests"
      ? [
          {
            label: "Received",
            people: data?.incoming ?? [],
            actions: ["accept", "decline", "block"] as Action[],
          },
          {
            label: "Sent",
            people: data?.outgoing ?? [],
            actions: ["cancel", "block"] as Action[],
          },
        ]
      : [
          {
            label: "",
            people:
              tab === "Discover"
                ? directoryContacts
                : tab === "Friends"
                  ? (data?.friends ?? [])
                  : (data?.blocked ?? []),
            actions: (tab === "Discover"
              ? ["request", "block"]
              : tab === "Friends"
                ? ["remove", "block"]
                : ["unblock"]) as Action[],
          },
        ];
  return (
    <div className="space-y-4">
      {command ? (
        <p className="text-sm text-[#627067]">
          Choose the person to {actions[command.action][0].toLowerCase()}.
        </p>
      ) : (
        <nav aria-label="Friend lists" className="flex flex-wrap gap-2">
          {tabs.map((item) => (
            <Button
              design
              key={item}
              type="button"
              aria-pressed={tab === item}
              onClick={() => {
                setTab(item);
                setSearch("");
                setStatus("");
                setError(undefined);
              }}
              className={`rounded-full px-4 py-2 text-sm font-semibold ${tab === item ? "bg-[#244a36] text-white" : "border border-[#d8ddd5] bg-white text-[#465d4b]"}`}
            >
              {item}
              {item === "Requests" && Boolean(data?.incoming.length)
                ? ` (${data?.incoming.length})`
                : ""}
            </Button>
          ))}
        </nav>
      )}
      <label className="block text-sm font-medium">
        Search by name
        <input
          type="search"
          maxLength={100}
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          className="mt-2 block w-full max-w-sm rounded-xl border border-[#d8ddd5] bg-white px-3 py-2"
        />
      </label>
      {loading && (
        <p role="status" className="text-sm text-[#627067]">
          Loading people…
        </p>
      )}
      {failure && (
        <p role="alert" className="text-sm text-red-800">
          {failure}
        </p>
      )}
      {status && (
        <p role="status" className="text-sm text-[#315c3e]">
          {status}
        </p>
      )}
      {!loading &&
        groups.map((group) => {
          const contacts = visible(group.people);
          return (
            <div key={group.label || tab} className="space-y-2">
              {group.label && (
                <h2 className="text-sm font-semibold">{group.label}</h2>
              )}
              {contacts.length === 0 && (
                <p className="text-sm text-[#627067]">
                  {query ? "No matching people." : "No people here yet."}
                </p>
              )}
              <div className="grid gap-3">
                {contacts.map((person) => (
                  <article
                    key={person.id}
                    aria-label={person.name}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#dfe2da] bg-white p-4"
                  >
                    <p className="font-medium break-all">{person.name}</p>
                    <div className="flex flex-wrap gap-2">
                      {!command &&
                        onInvite &&
                        (person.canPlan ??
                          (tab === "Discover" &&
                            matchable?.has(person.id))) && (
                          <Button
                            design
                            disabled={busy}
                            type="button"
                            onClick={() => onInvite(person.id, person.name)}
                            className="rounded-lg bg-[#244a36] px-3 py-2 text-xs text-white"
                          >
                            Ask Scout
                          </Button>
                        )}
                      {group.actions.map((action) => (
                        <Button
                          design
                          key={action}
                          disabled={change.isPending}
                          type="button"
                          onClick={() => void apply(person, action)}
                          className={`rounded-lg border px-3 py-2 text-xs font-semibold ${action === "block" ? "text-red-800" : "text-[#315c3e]"}`}
                        >
                          {actions[action][0]}
                        </Button>
                      ))}
                    </div>
                  </article>
                ))}
              </div>
            </div>
          );
        })}
    </div>
  );
}
