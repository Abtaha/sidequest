"use client";

import type { PeopleProps } from "./types";
import { FriendsPanel } from "./friends-panel";
import { PageHeading } from "./shared";

export function PeopleView({ onInvite, people, busy }: PeopleProps) {
  return (
    <div className="mx-auto max-w-[1100px] px-5 py-8 md:px-9 md:py-10">
      <PageHeading
        eyebrow="Your connections"
        title="People"
        copy="Find people, manage friend requests, and ask Scout to plan with someone."
      />
      <div className="mt-7">
        <FriendsPanel
          onInvite={onInvite}
          busy={busy}
          matchable={new Set(people.map((person) => person.id))}
        />
      </div>
    </div>
  );
}
