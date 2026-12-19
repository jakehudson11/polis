/**
 * Internal conversation-purge API used by Agora when a deliberation reaches
 * the end of its retention window.
 *
 * POST /api/v3/internal/conversations/erase
 * Auth: `x-polis-internal-key` must equal POLIS_INTERNAL_PROXY_SECRET.
 * Body: { conversation_id?: string, zid?: number }
 *
 * Removes every conversation-scoped row (participants, votes, comments, math,
 * reports, invitations, meetings, metadata and the conversation itself) in one
 * transaction. The endpoint is idempotent: an already-purged conversation
 * returns success with zero counts.
 */
import { Request, Response } from "express";
import pg from "../db/pg-query";
import { failJson } from "../utils/fail";
import logger from "../utils/logger";
import { isInternalKeyValid } from "./userErasure";

interface ConversationEraseBody {
  conversation_id?: unknown;
  zid?: unknown;
}

async function deleteIfExists(
  client: any,
  table: string,
  where: string,
  params: unknown[],
  counts: Record<string, number>
): Promise<void> {
  const reg = await client.query("SELECT to_regclass($1) AS reg", [`public.${table}`]);
  if (!reg.rows[0]?.reg) return;
  const result = await client.query(`DELETE FROM ${table} WHERE ${where}`, params);
  counts[table] = (counts[table] ?? 0) + (result.rowCount ?? 0);
}

export async function handle_POST_internal_conversations_erase(
  req: Request,
  res: Response
): Promise<void> {
  if (!isInternalKeyValid(req)) {
    failJson(res, 403, "polis_err_internal_auth");
    return;
  }

  const body = (req.body || {}) as ConversationEraseBody;
  const conversationId =
    typeof body.conversation_id === "string" ? body.conversation_id.trim() : "";
  const bodyZid = Number(body.zid);
  const hasBodyZid = Number.isInteger(bodyZid) && bodyZid > 0;

  if (!conversationId && !hasBodyZid) {
    failJson(res, 400, "polis_err_conversation_erase_missing_identifier");
    return;
  }

  try {
    const result = await pg.withTransaction(async (client: any) => {
      let zid: number | null = hasBodyZid ? bodyZid : null;
      if (zid == null && conversationId) {
        const found = await client.query(
          "SELECT zid FROM zinvites WHERE zinvite = $1 LIMIT 1",
          [conversationId]
        );
        const foundZid = Number(found.rows[0]?.zid);
        if (!Number.isInteger(foundZid) || foundZid <= 0) {
          return { zid: null as number | null, counts: {} as Record<string, number> };
        }
        zid = foundZid;
      }
      if (zid == null) {
        return { zid: null as number | null, counts: {} as Record<string, number> };
      }

      const counts: Record<string, number> = {};
      const byZid = async (table: string) =>
        deleteIfExists(client, table, "zid = $1", [zid], counts);
      const byMeetingSubquery = async (table: string) =>
        deleteIfExists(
          client,
          table,
          "meeting_id IN (SELECT meeting_id FROM meetings WHERE zid = $1)",
          [zid],
          counts
        );

      // Conversation-scoped children first, then participants/meetings/groups,
      // then the conversation itself. Optional tables are skipped when absent
      // so older/newer Polis schemas both work.
      await deleteIfExists(
        client,
        "math_report_correlationmatrix",
        "rid IN (SELECT rid FROM reports WHERE zid = $1)",
        [zid],
        counts
      );
      await byZid("report_comment_selections");
      await byZid("reports");
      await byZid("comment_translations");
      await byZid("comments");
      await byZid("conversation_translations");

      await byZid("conversation_invitations");
      await byZid("conversation_join_requests");
      await byZid("topic_agenda_selections");
      await byZid("participant_topic_completions");
      await byZid("deliberation_group_members");

      await byMeetingSubquery("transcript_segments");
      await byMeetingSubquery("meeting_attendance");
      await byMeetingSubquery("agent_comments");
      await byMeetingSubquery("meeting_agent_state");
      await byZid("meeting_oauth_tokens");
      await byZid("meetings");

      await byZid("treevite_login_codes");
      await byZid("treevite_invites");
      await byZid("treevite_waves");

      await byZid("participant_metadata_choices");
      await byZid("participant_metadata_answers");
      await byZid("participant_metadata_questions");
      await byZid("participant_locations");
      await byZid("participants_extended");
      await byZid("participants");

      await byZid("crowd_mod");
      await byZid("event_ptpt_no_more_comments");
      await byZid("stars");
      await byZid("trashes");
      await byZid("votes_latest_unique");
      await byZid("votes");

      await byZid("permanentCookieZidJoins");
      await byZid("page_ids");
      await byZid("upvotes");
      await byZid("suzinvites");
      await byZid("zinvites");

      await byZid("math_ticks");
      await byZid("math_main");
      await byZid("math_profile");
      await byZid("math_ptptstats");
      await byZid("math_cache");
      await byZid("math_bidtopid");
      await byZid("math_exportstatus");
      await byZid("conversation_delphi_config");
      await byZid("deliberation_groups");

      await byZid("conversations");

      return { zid, counts };
    });

    logger.info("Polis conversation erasure completed", {
      conversation_id: conversationId || undefined,
      zid: result.zid,
      counts: result.counts,
    });

    res.status(200).json({
      success: true,
      erased: result.zid != null,
      zid: result.zid,
      counts: result.counts,
    });
  } catch (error: any) {
    logger.error("Polis conversation erasure failed", {
      conversation_id: conversationId || undefined,
      error: error?.message,
      stack: error?.stack,
    });
    failJson(res, 500, "polis_err_conversation_erase_failed", error);
  }
}
