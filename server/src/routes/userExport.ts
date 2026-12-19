/**
 * Internal user-export API used by Agora's "Download my data".
 *
 * POST /api/v3/internal/users/export
 * Auth: `x-polis-internal-key` must equal POLIS_INTERNAL_PROXY_SECRET.
 * Body: { polis_uids?: number[], external_ids?: string[], emails?: string[] }
 *
 * Returns the Polis-side personal data for the matching uid(s): profile, xid
 * mappings, participation, votes, comments, metadata, locations and activity.
 * No credentials/tokens are returned.
 */
import { Request, Response } from "express";
import pg from "../db/pg-query";
import { failJson } from "../utils/fail";
import logger from "../utils/logger";
import { isInternalKeyValid, normaliseIdentifiers } from "./userErasure";

export async function handle_POST_internal_users_export(
  req: Request,
  res: Response
): Promise<void> {
  if (!isInternalKeyValid(req)) {
    failJson(res, 403, "polis_err_internal_auth");
    return;
  }

  const body = (req.body || {}) as {
    polis_uids?: unknown;
    external_ids?: unknown;
    emails?: unknown;
  };
  const { polisUids, externalIds, emails } = normaliseIdentifiers(body);
  if (polisUids.length === 0 && externalIds.length === 0 && emails.length === 0) {
    failJson(res, 400, "polis_err_user_export_missing_identifiers");
    return;
  }

  try {
    const result = await pg.withTransaction(async (client) => {
      const uids = new Set<number>(polisUids);

      if (externalIds.length > 0) {
        const xidRows = await client.query(
          `SELECT DISTINCT uid FROM xids WHERE xid = ANY($1::text[]) AND uid IS NOT NULL`,
          [externalIds]
        );
        for (const row of xidRows.rows) uids.add(Number(row.uid));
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
        return { polis_uids: [], data: null };
      }

      const q = (sql: string, params: unknown[] = []) => client.query(sql, params);

      const profile = await q(
        `SELECT uid, hname, username, email, created
           FROM users
          WHERE uid = ANY($1::int[])
          ORDER BY uid`,
        [uidList]
      );
      const xids = await q(
        `SELECT uid, owner, xid, x_profile_image_url, x_name, x_email,
                created, modified, zid, pid
           FROM xids
          WHERE uid = ANY($1::int[])
          ORDER BY created`,
        [uidList]
      );
      const participants = await q(
        `SELECT p.zid, c.topic, p.pid, p.vote_count, p.last_interaction,
                p.subscribed, p.last_notified, p.nsli, p.mod, p.created
           FROM participants p
           LEFT JOIN conversations c ON c.zid = p.zid
          WHERE p.uid = ANY($1::int[])
          ORDER BY p.zid`,
        [uidList]
      );
      const participantExtended = await q(
        `SELECT uid, zid, referrer, parent_url, created, modified,
                subscribe_email, show_translation_activated, origin
           FROM participants_extended
          WHERE uid = ANY($1::int[])
             OR (cardinality($2::text[]) > 0 AND lower(subscribe_email) = ANY($2::text[]))
          ORDER BY zid`,
        [uidList, emails]
      );
      const votes = await q(
        `SELECT v.zid, v.pid, v.tid, v.vote, v.created, v.high_priority,
                c.txt AS comment_txt
           FROM votes v
           JOIN participants p ON p.zid = v.zid AND p.pid = v.pid
           LEFT JOIN comments c ON c.zid = v.zid AND c.tid = v.tid
          WHERE p.uid = ANY($1::int[])
          ORDER BY v.created`,
        [uidList]
      );
      const comments = await q(
        `SELECT zid, tid, pid, txt, created, modified, mod, active, anon, is_seed
           FROM comments
          WHERE uid = ANY($1::int[])
          ORDER BY created`,
        [uidList]
      );
      const metadata = await q(
        `SELECT c.zid, c.pid, c.pmqid, q.key AS question_key, c.pmaid,
                a.value, c.alive, c.created
           FROM participant_metadata_choices c
           JOIN participants p ON p.zid = c.zid AND p.pid = c.pid
           LEFT JOIN participant_metadata_answers a ON a.pmaid = c.pmaid
           LEFT JOIN participant_metadata_questions q ON q.pmqid = c.pmqid
          WHERE p.uid = ANY($1::int[])
          ORDER BY c.zid, c.created`,
        [uidList]
      );
      const locations = await q(
        `SELECT zid, uid, pid, lat, lng, created, source
           FROM participant_locations
          WHERE uid = ANY($1::int[])
          ORDER BY created`,
        [uidList]
      );
      const topicAgenda = await q(
        `SELECT t.zid, t.pid, t.archetypal_selections, t.delphi_job_id,
                t.total_selections, t.created_at, t.updated_at
           FROM topic_agenda_selections t
           JOIN participants p ON p.zid = t.zid AND p.pid = t.pid
          WHERE p.uid = ANY($1::int[])
          ORDER BY t.created_at`,
        [uidList]
      );
      const upvotes = await q(
        `SELECT uid, zid FROM upvotes WHERE uid = ANY($1::int[]) ORDER BY zid`,
        [uidList]
      );
      const stars = await q(
        `SELECT s.zid, s.pid, s.tid, s.starred, s.created
           FROM stars s
           JOIN participants p ON p.zid = s.zid AND p.pid = s.pid
          WHERE p.uid = ANY($1::int[])
          ORDER BY s.created`,
        [uidList]
      );
      const trashes = await q(
        `SELECT t.zid, t.pid, t.tid, t.trashed, t.created
           FROM trashes t
           JOIN participants p ON p.zid = t.zid AND p.pid = t.pid
          WHERE p.uid = ANY($1::int[])
          ORDER BY t.created`,
        [uidList]
      );
      const crowdMod = await q(
        `SELECT cm.zid, cm.pid, cm.tid, cm.created, cm.as_important,
                cm.as_factual, cm.as_feeling, cm.as_notmyfeeling, cm.as_notgoodidea,
                cm.as_notfact, cm.as_unsure, cm.as_spam, cm.as_abusive, cm.as_offtopic
           FROM crowd_mod cm
           JOIN participants p ON p.zid = cm.zid AND p.pid = cm.pid
          WHERE p.uid = ANY($1::int[])
          ORDER BY cm.created`,
        [uidList]
      );
      const invitesSent = await q(
        `SELECT inviter_uid, created
           FROM inviters
          WHERE inviter_uid = ANY($1::int[])
          ORDER BY created`,
        [uidList]
      );
      const agreementSignatures = await q(
        `SELECT uid, name, company_name, github_id, email, agreement_version, created
           FROM contributer_agreement_signatures
          WHERE uid = ANY($1::int[])
          ORDER BY created`,
        [uidList]
      );
      const socialSettings = await q(
        `SELECT uid, polis_pic FROM social_settings WHERE uid = ANY($1::int[])`,
        [uidList]
      );
      const demographicData = await q(
        `SELECT uid, fb_gender, ms_birth_year_estimate_fb, ms_gender_estimate_fb,
                fb_timestamp, ms_fb_timestamp, ms_response, gender_guess, birth_year_guess
           FROM demographic_data
          WHERE uid = ANY($1::int[])`,
        [uidList]
      );
      const metrics = await q(
        `SELECT uid, type, dur, hashedpc, created
           FROM metrics
          WHERE uid = ANY($1::int[])
          ORDER BY created`,
        [uidList]
      );
      const oidcMappings = await q(
        `SELECT uid, oidc_sub, created
           FROM oidc_user_mappings
          WHERE uid = ANY($1::int[])
          ORDER BY created`,
        [uidList]
      );
      const joinRequests = await q(
        `SELECT zid, uid, status, requested_at, reviewed_at
           FROM conversation_join_requests
          WHERE uid = ANY($1::int[])
          ORDER BY requested_at`,
        [uidList]
      );
      const meetingAttendance = await q(
        `SELECT ma.meeting_id, m.zid, ma.speaker_name, ma.joined_at, ma.left_at,
                ma.total_speaking_seconds, ma.created_at
           FROM meeting_attendance ma
           JOIN meetings m ON m.meeting_id = ma.meeting_id
           JOIN participants p ON p.zid = m.zid AND p.pid = ma.speaker_pid
          WHERE p.uid = ANY($1::int[])
          ORDER BY ma.joined_at`,
        [uidList]
      );
      const transcriptSegments = await q(
        `SELECT ts.segment_id, ts.meeting_id, m.zid, ts.text, ts.start_time,
                ts.end_time, ts.language, ts.confidence, ts.created_at
           FROM transcript_segments ts
           JOIN meetings m ON m.meeting_id = ts.meeting_id
           JOIN participants p ON p.zid = m.zid AND p.pid = ts.speaker_pid
          WHERE p.uid = ANY($1::int[])
          ORDER BY ts.created_at`,
        [uidList]
      );

      return {
        polis_uids: uidList,
        data: {
          exported_at: new Date().toISOString(),
          profile: profile.rows,
          xids: xids.rows,
          participants: participants.rows,
          participant_extended: participantExtended.rows,
          votes: votes.rows,
          comments: comments.rows,
          metadata: metadata.rows,
          locations: locations.rows,
          topic_agenda: topicAgenda.rows,
          upvotes: upvotes.rows,
          stars: stars.rows,
          trashes: trashes.rows,
          crowd_mod: crowdMod.rows,
          invites_sent: invitesSent.rows,
          agreement_signatures: agreementSignatures.rows,
          social_settings: socialSettings.rows,
          demographic_data: demographicData.rows,
          metrics: metrics.rows,
          oidc_mappings: oidcMappings.rows,
          join_requests: joinRequests.rows,
          meeting_attendance: meetingAttendance.rows,
          transcript_segments: transcriptSegments.rows,
        },
      };
    });

    res.status(200).json({ success: true, ...result });
  } catch (error: any) {
    logger.error("Polis user export failed", {
      error: error?.message,
      stack: error?.stack,
    });
    failJson(res, 500, "polis_err_user_export_failed", error);
  }
}
