import { z } from "zod";

/** A skill of a teammate, as the Panel route `team-skills/list` answers it. */
export const TeamSkill = z
  .object({
    inventory_id: z.number(),
    owner_user_id: z.string(),
    owner_name: z.string(),
    name: z.string(),
    content_hash: z.string(),
    harness: z.string(),
    online: z.boolean(),
    reported_at_ms: z.number(),
  })
  .loose();
export type TeamSkill = z.infer<typeof TeamSkill>;

export const SkillCopyStatus = z.enum(["waiting", "ready", "installed", "kept_existing", "failed", "cancelled"]);
export type SkillCopyStatus = z.infer<typeof SkillCopyStatus>;

const copyRow = {
  copy_id: z.string().min(1),
  name: z.string(),
  harness: z.string(),
  status: SkillCopyStatus,
  reason: z.string().nullable(),
  requested_hash: z.string(),
  sent_hash: z.string().nullable(),
  created_at_ms: z.number(),
  updated_at_ms: z.number(),
};

/** One copy as this machine sees it: to send as the owner, or to take as the requester. */
export const SkillCopyRow = z.discriminatedUnion("role", [
  z
    .object({
      ...copyRow,
      role: z.literal("owner"),
      requester_name: z.string(),
      root_kind: z.string(),
      relative_path: z.string(),
    })
    .loose(),
  z
    .object({
      ...copyRow,
      role: z.literal("requester"),
      owner_name: z.string(),
      owner_online: z.boolean(),
    })
    .loose(),
]);
export type SkillCopyRow = z.infer<typeof SkillCopyRow>;
export type OwnerCopyRow = Extract<SkillCopyRow, { role: "owner" }>;
export type RequesterCopyRow = Extract<SkillCopyRow, { role: "requester" }>;

/** One of this user's requests, for the screens. It holds no path and no file content. */
export const CopyView = z.object({
  copyId: z.string(),
  name: z.string(),
  ownerName: z.string(),
  ownerOnline: z.boolean(),
  status: SkillCopyStatus,
  reason: z.string().nullable(),
  /** The skill arrived and a skill of that name is here: nothing changes until the user chooses. */
  needsChoice: z.boolean(),
  /** The owner edited the skill's SKILL.md between the choice and the send, so the newer one came. */
  changed: z.boolean(),
  /** Arrived and not yet seen in the Inbox on this machine. */
  unseen: z.boolean(),
  at: z.number(),
});
export type CopyView = z.infer<typeof CopyView>;

export const SkillCopiesState = z.object({
  /** False when the server has no skill copy: the screens hide the feature. */
  supported: z.boolean(),
  copies: z.array(CopyView),
  /** Teammates who copied a skill from this machine. */
  given: z.array(z.object({ copyId: z.string(), name: z.string(), requesterName: z.string(), at: z.number() })),
  /** Arrivals not seen plus copies that need a choice. */
  count: z.number(),
  /** A notice changed since the Inbox was last opened. */
  fresh: z.boolean(),
});
export type SkillCopiesState = z.infer<typeof SkillCopiesState>;

export const emptyCopies = (supported: boolean): SkillCopiesState => ({ supported, copies: [], given: [], count: 0, fresh: false });

export const TeamSkillsResult = z.object({ supported: z.boolean(), ok: z.boolean(), skills: z.array(TeamSkill) });
export type TeamSkillsResult = z.infer<typeof TeamSkillsResult>;

export const CopyActionResult = z.object({ ok: z.boolean(), state: SkillCopiesState });
export type CopyActionResult = z.infer<typeof CopyActionResult>;

export const CopyChoice = z.enum(["replace", "keep", "cancel"]);
export type CopyChoice = z.infer<typeof CopyChoice>;
