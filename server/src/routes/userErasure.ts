/**
 * Internal user-erasure API used by Agora when an Agora account is erased.
 *
 * POST /api/v3/internal/users/erase
 * Auth: `x-polis-internal-key` must equal POLIS_INTERNAL_PROXY_SECRET.
 * Body: { polis_uids?: number[], external_ids?: string[], emails?: string[] }
 *
 * The handler resolves every matching Polis uid from the supplied identifiers,
 * then in one transaction removes the person's participation, votes, metadata,
 * xid mappings, tokens and profile data. Rows that keep deliberation integrity
 * (authored comments, owned conversations) are retained with their author
 * references pointing at the tombstoned user row, whose email/name/login
 * credentials are cleared.
 */
import crypto from "crypto";
import { Request, Response } from "express";
import Config from "../config";
import pg from "../db/pg-query";
import { failJson } from "../utils/fail";
import logger from "../utils/logger";

interface EraseBody {
  polis_uids?: unknown;
  external_ids?: unknown;
  emails?: unknown;
}

const MAX_IDENTIFIERS = 250;

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value === undefined || value === null) return [];
  return [value];
}

export function isInternalKeyValid(req: Request): boolean {
  const expected = Config.polisInternalProxySecret || "";
  const header = req.headers["x-polis-internal-key"];
  const provided = Array.isArray(header) ? header[0] : header;
  if (!expected || typeof provided !== "string" || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function normaliseIdentifiers(body: EraseBody): {
  polisUids: number[];
  externalIds: string[];
  emails: string[];
} {
  const polisUids = [
    ...new Set(
      asArray(body.polis_uids)
        .map((v) => Number(v))
        .filter((n) => Number.isInteger(n) && n > 0)
    ),
  ].slice(0, MAX_IDENTIFIERS);

  const externalIds = [
    ...new Set(
      asArray(body.external_ids)
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.trim())
        .filter((v) => v.length > 0 && v.length <= 255)
    ),
  ].slice(0, MAX_IDENTIFIERS);

  const emails = [
    ...new Set(
      asArray(body.emails)
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.trim().toLowerCase())
        .filter((v) => v.length > 0 && v.length <= 255)
    ),
  ].slice(0, MAX_IDENTIFIERS);

  return { polisUids, externalIds, emails };
}

export async function handle_POST_internal_users_erase(
  req: Request,
  res: Response
): Promise<void> {
  if (!isInternalKeyValid(req)) {
    failJson(res, 403, "polis_err_internal_auth");
    return;
  }

  const body = (req.body || {}) as EraseBody;
  const { polisUids, externalIds, emails } = normaliseIdentifiers(body);
  if (polisUids.length === 0 && externalIds.length === 0 && emails.length === 0) {
    failJson(res, 400, "polis_err_user_erase_missing_identifiers");
    return;
  }

  try {
    const result = await pg.withTransaction(async (client) => {
      const uids = new Set<number>(polisUids);

      if (externalIds.length > 0) {
        const rows = await client.query(
          `SELECT DISTINCT uid FROM xids WHERE xid = ANY($1::text[]) AND uid IS NOT NULL`,
          [externalIds]
        );
        for (const row of rows.rows) uids.add(Number(row.uid));
      }

      if (emails.length > 0) {
        const userRows = await client.query(
          `SELECT DISTINCT uid FROM users WHERE lower(email) = ANY($1::text[])`,
          [emails]
        );
        for (const row of userRows.rows) uids.add(Number(row.uid));

        const xidRows = await client.query(
          `SELECT DISTINCT uid FROM xids WHERE lower(x_email) = ANY($1::text[]) AND uid IS NOT NULL`,
          [emails]
        );
        for (const row of xidRows.rows) uids.add(Number(row.uid));
      }

      const uidList = [...uids].filter((n) => Number.isInteger(n) && n > 0);
      if (uidList.length === 0) {
        return {
          erasedUids: [] as number[],
          counts: {} as Record<string, number>,
        };
      }

      const counts: Record<string, number> = {};
      const run = async (
        name: string,
        sql: string,
        params: unknown[] = []
      ): Promise<void> => {
        const queryResult = await client.query(sql, params);
        counts[name] = (counts[name] ?? 0) + (queryResult.rowCount ?? 0);
      };

      await client.query(
        `CREATE TEMP TABLE _erase_uids (uid integer PRIMARY KEY) ON COMMIT DROP`
      );
      await client.query(
        `INSERT INTO _erase_uids (uid)
         SELECT unnest($1::int[])
         ON CONFLICT DO NOTHING`,
        [uidList]
      );
      await client.query(
        `CREATE TEMP TABLE _erase_ptpts (
           zid integer NOT NULL,
           pid integer NOT NULL,
           PRIMARY KEY (zid, pid)
         ) ON COMMIT DROP`
      );
      await client.query(
        `INSERT INTO _erase_ptpts (zid, pid)
         SELECT p.zid, p.pid
           FROM participants p
           JOIN _erase_uids u ON u.uid = p.uid`
      );
      await client.query(
        `CREATE TEMP TABLE _erase_pmaids (pmaid integer PRIMARY KEY) ON COMMIT DROP`
      );
      await client.query(
        `INSERT INTO _erase_pmaids (pmaid)
         SELECT DISTINCT c.pmaid
           FROM participant_metadata_choices c
           JOIN _erase_ptpts e ON e.zid = c.zid AND e.pid = c.pid
          WHERE c.pmaid IS NOT NULL`
      );

      // Comments keep the conversation structure, but their personal text and
      // translations are removed. The unique placeholder includes the comment
      // id because (zid, txt) is unique.
      await run(
        "comment_translations_deleted",
        `DELETE FROM comment_translations ct
           USING comments c, _erase_uids u
          WHERE ct.zid = c.zid
            AND ct.tid = c.tid
            AND c.uid = u.uid`
      );
      await run(
        "comments_redacted",
        `UPDATE comments c
            SET txt = '[deleted:' || c.tid || ']'
          WHERE c.uid IN (SELECT uid FROM _erase_uids)`
      );

      // Participant-scoped tables, keyed by the composite (zid, pid) because
      // Polis allocates pids per conversation.
      await run(
        "votes_deleted",
        `DELETE FROM votes v
           USING _erase_ptpts e
          WHERE v.zid = e.zid AND v.pid = e.pid`
      );
      await run(
        "votes_latest_deleted",
        `DELETE FROM votes_latest_unique v
           USING _erase_ptpts e
          WHERE v.zid = e.zid AND v.pid = e.pid`
      );
      await run(
        "stars_deleted",
        `DELETE FROM stars s
           USING _erase_ptpts e
          WHERE s.zid = e.zid AND s.pid = e.pid`
      );
      await run(
        "trashes_deleted",
        `DELETE FROM trashes t
           USING _erase_ptpts e
          WHERE t.zid = e.zid AND t.pid = e.pid`
      );
      await run(
        "crowd_mod_deleted",
        `DELETE FROM crowd_mod c
           USING _erase_ptpts e
          WHERE c.zid = e.zid AND c.pid = e.pid`
      );
      await run(
        "participant_metadata_choices_deleted",
        `DELETE FROM participant_metadata_choices c
           USING _erase_ptpts e
          WHERE c.zid = e.zid AND c.pid = e.pid`
      );
      await run(
        "participant_metadata_answers_deleted",
        `DELETE FROM participant_metadata_answers a
           USING _erase_pmaids m
          WHERE a.pmaid = m.pmaid
            AND NOT EXISTS (
              SELECT 1 FROM participant_metadata_choices c WHERE c.pmaid = a.pmaid
            )`
      );
      await run(
        "participant_locations_deleted",
        `DELETE FROM participant_locations l
           USING _erase_ptpts e
          WHERE l.zid = e.zid AND l.pid = e.pid`
      );
      await run(
        "topic_agenda_selections_deleted",
        `DELETE FROM topic_agenda_selections t
           USING _erase_ptpts e
          WHERE t.zid = e.zid AND t.pid = e.pid`
      );
      await run(
        "event_ptpt_no_more_comments_deleted",
        `DELETE FROM event_ptpt_no_more_comments t
           USING _erase_ptpts e
          WHERE t.zid = e.zid AND t.pid = e.pid`
      );
      await run(
        "deliberation_group_members_deleted",
        `DELETE FROM deliberation_group_members m
           USING _erase_ptpts e
          WHERE m.zid = e.zid AND m.pid = e.pid`
      );
      await run(
        "participant_topic_completions_deleted",
        `DELETE FROM participant_topic_completions c
           USING _erase_ptpts e
          WHERE c.zid = e.zid AND c.pid = e.pid`
      );
      await run(
        "treevite_login_codes_deleted",
        `DELETE FROM treevite_login_codes l
           USING _erase_ptpts e
          WHERE l.zid = e.zid AND l.pid = e.pid`
      );
      await run(
        "treevite_invites_deleted",
        `DELETE FROM treevite_invites t
           USING _erase_ptpts e
          WHERE t.zid = e.zid
            AND (t.invite_owner_pid = e.pid OR t.invite_used_by_pid = e.pid)`
      );
      await run(
        "meeting_attendance_deleted",
        `DELETE FROM meeting_attendance ma
           USING meetings m, _erase_ptpts e
          WHERE ma.meeting_id = m.meeting_id
            AND m.zid = e.zid
            AND ma.speaker_pid = e.pid`
      );
      await run(
        "transcript_segments_deleted",
        `DELETE FROM transcript_segments ts
           USING meetings m, _erase_ptpts e
          WHERE ts.meeting_id = m.meeting_id
            AND m.zid = e.zid
            AND ts.speaker_pid = e.pid`
      );
      await run(
        "participants_extended_deleted",
        `DELETE FROM participants_extended pe
          WHERE pe.uid = ANY($1::int[])
             OR (cardinality($2::text[]) > 0 AND lower(pe.subscribe_email) = ANY($2::text[]))`,
        [uidList, emails]
      );

      // Participants with authored comments must stay because comments has a
      // NO ACTION FK to participants; all other participants are removed.
      await run(
        "participants_deleted",
        `DELETE FROM participants p
           USING _erase_ptpts e
          WHERE p.zid = e.zid
            AND p.pid = e.pid
            AND NOT EXISTS (
              SELECT 1 FROM comments c WHERE c.zid = p.zid AND c.pid = p.pid
            )`
      );

      // User-scoped rows and credentials.
      await run(
        "xids_deleted",
        `DELETE FROM xids
          WHERE uid = ANY($1::int[])
             OR owner = ANY($1::int[])
             OR xid = ANY($2::text[])
             OR (cardinality($3::text[]) > 0 AND lower(x_email) = ANY($3::text[]))`,
        [uidList, externalIds, emails]
      );
      await run(
        "xid_whitelist_deleted",
        `DELETE FROM xid_whitelist
          WHERE owner = ANY($1::int[])
             OR xid = ANY($2::text[])
             OR lower(xid) = ANY($3::text[])`,
        [uidList, externalIds, emails]
      );
      await run(
        "upvotes_deleted",
        `DELETE FROM upvotes WHERE uid = ANY($1::int[])`,
        [uidList]
      );
      await run(
        "inviters_deleted",
        `DELETE FROM inviters
          WHERE inviter_uid = ANY($1::int[])
             OR (cardinality($2::text[]) > 0 AND lower(invited_email) = ANY($2::text[]))`,
        [uidList, emails]
      );
      await run(
        "suzinvites_deleted",
        `DELETE FROM suzinvites
          WHERE owner = ANY($1::int[])
             OR xid = ANY($2::text[])
             OR lower(xid) = ANY($3::text[])`,
        [uidList, externalIds, emails]
      );
      await run(
        "einvites_deleted",
        `DELETE FROM einvites
          WHERE cardinality($1::text[]) > 0 AND lower(email) = ANY($1::text[])`,
        [emails]
      );
      await run(
        "email_validations_deleted",
        `DELETE FROM email_validations
          WHERE cardinality($1::text[]) > 0 AND lower(email) = ANY($1::text[])`,
        [emails]
      );
      await run(
        "beta_deleted",
        `DELETE FROM beta
          WHERE cardinality($1::text[]) > 0 AND lower(email) = ANY($1::text[])`,
        [emails]
      );
      await run(
        "contributer_agreement_signatures_deleted",
        `DELETE FROM contributer_agreement_signatures
          WHERE uid = ANY($1::int[])
             OR (cardinality($2::text[]) > 0 AND lower(email) = ANY($2::text[]))`,
        [uidList, emails]
      );
      await run(
        "demographic_data_deleted",
        `DELETE FROM demographic_data WHERE uid = ANY($1::int[])`,
        [uidList]
      );
      await run(
        "metrics_deleted",
        `DELETE FROM metrics WHERE uid = ANY($1::int[])`,
        [uidList]
      );
      await run(
        "social_settings_deleted",
        `DELETE FROM social_settings WHERE uid = ANY($1::int[])`,
        [uidList]
      );
      await run(
        "oidc_user_mappings_deleted",
        `DELETE FROM oidc_user_mappings WHERE uid = ANY($1::int[])`,
        [uidList]
      );
      await run(
        "meeting_oauth_tokens_deleted",
        `DELETE FROM meeting_oauth_tokens WHERE uid = ANY($1::int[])`,
        [uidList]
      );
      await run(
        "conversation_join_requests_deleted",
        `DELETE FROM conversation_join_requests WHERE uid = ANY($1::int[])`,
        [uidList]
      );
      await run(
        "conversation_join_requests_reviewed_cleared",
        `UPDATE conversation_join_requests
            SET reviewed_by = NULL
          WHERE reviewed_by = ANY($1::int[])`,
        [uidList]
      );
      await run(
        "conversation_invitations_deleted",
        `DELETE FROM conversation_invitations WHERE created_by = ANY($1::int[])`,
        [uidList]
      );
      await run(
        "auth_tokens_deleted",
        `DELETE FROM auth_tokens WHERE uid = ANY($1::int[])`,
        [uidList]
      );
      await run(
        "pwreset_tokens_deleted",
        `DELETE FROM pwreset_tokens WHERE uid = ANY($1::int[])`,
        [uidList]
      );
      await run(
        "jianiuevyew_deleted",
        `DELETE FROM jianiuevyew WHERE uid = ANY($1::int[])`,
        [uidList]
      );
      await run(
        "apikeys_deleted",
        `DELETE FROM apikeysndvweifu WHERE uid = ANY($1::int[])`,
        [uidList]
      );
      await run(
        "facebook_friends_deleted",
        `DELETE FROM facebook_friends
          WHERE uid = ANY($1::int[]) OR friend = ANY($1::int[])`,
        [uidList]
      );
      await run(
        "facebook_users_deleted",
        `DELETE FROM facebook_users WHERE uid = ANY($1::int[])`,
        [uidList]
      );
      await run(
        "twitter_users_deleted",
        `DELETE FROM twitter_users WHERE uid = ANY($1::int[])`,
        [uidList]
      );
      await run(
        "contexts_creator_cleared",
        `UPDATE contexts SET creator = NULL WHERE creator = ANY($1::int[])`,
        [uidList]
      );
      await run(
        "courses_owner_cleared",
        `UPDATE courses SET owner = NULL WHERE owner = ANY($1::int[])`,
        [uidList]
      );

      // Tombstone the user row so retained rows keep referential integrity but
      // no longer identify the person and email login is impossible.
      await run(
        "users_tombstoned",
        `UPDATE users
            SET hname = NULL,
                email = NULL,
                username = NULL,
                zinvite = NULL,
                oinvite = NULL,
                is_owner = FALSE,
                site_owner = FALSE
          WHERE uid = ANY($1::int[])`,
        [uidList]
      );

      return { erasedUids: uidList, counts };
    });

    logger.info("Polis user erasure completed", {
      erased_uids: result.erasedUids,
      counts: result.counts,
    });

    res.status(200).json({
      success: true,
      erased_uids: result.erasedUids,
      counts: result.counts,
    });
  } catch (error: any) {
    logger.error("Polis user erasure failed", {
      error: error?.message,
      stack: error?.stack,
    });
    failJson(res, 500, "polis_err_user_erase_failed", error);
  }
}
