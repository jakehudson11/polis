import { jest, describe, it, expect, beforeEach } from "@jest/globals";

const mocks = {
  isInternalKeyValid: jest.fn(),
  withTransaction: jest.fn(),
  failJson: jest.fn(),
};

jest.mock("../../src/routes/userErasure", () => ({
  isInternalKeyValid: mocks.isInternalKeyValid,
}));
jest.mock("../../src/db/pg-query", () => ({
  __esModule: true,
  default: { withTransaction: mocks.withTransaction },
}));
jest.mock("../../src/utils/fail", () => ({
  failJson: mocks.failJson,
}));
jest.mock("../../src/utils/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn() },
}));

import { handle_POST_internal_conversations_erase } from "../../src/routes/conversationErasure";

function createRes() {
  const json = jest.fn();
  const status = jest.fn(() => ({ json }));
  return { status, json } as any;
}

describe("internal conversation erasure", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mocks.isInternalKeyValid.mockReturnValue(true);
  });

  it("rejects an invalid internal key", async () => {
    mocks.isInternalKeyValid.mockReturnValue(false);
    const res = createRes();

    await handle_POST_internal_conversations_erase(
      { headers: {}, body: { conversation_id: "abc" } } as any,
      res
    );

    expect(mocks.failJson).toHaveBeenCalledWith(res, 403, "polis_err_internal_auth");
    expect(mocks.withTransaction).not.toHaveBeenCalled();
  });

  it("requires a conversation_id or zid", async () => {
    const res = createRes();

    await handle_POST_internal_conversations_erase({ headers: {}, body: {} } as any, res);

    expect(mocks.failJson).toHaveBeenCalledWith(
      res,
      400,
      "polis_err_conversation_erase_missing_identifier"
    );
  });

  it("resolves zid and deletes every conversation-scoped row", async () => {
    const deleted: string[] = [];
    const client = {
      query: jest.fn(async (sql: string, params?: unknown[]) => {
        if (sql.includes("to_regclass")) return { rows: [{ reg: "table" }] };
        if (sql.startsWith("SELECT zid FROM zinvites")) {
          expect(params).toEqual(["conv-1"]);
          return { rows: [{ zid: 12 }] };
        }
        if (sql.startsWith("DELETE FROM ")) {
          const table = sql.slice("DELETE FROM ".length).split(" ")[0];
          deleted.push(table);
          return { rowCount: table === "comments" ? 3 : 1 };
        }
        return { rows: [] };
      }),
    };
    mocks.withTransaction.mockImplementation(async (fn: any) => fn(client));
    const res = createRes();

    await handle_POST_internal_conversations_erase(
      { headers: { "x-polis-internal-key": "secret" }, body: { conversation_id: "conv-1" } } as any,
      res
    );

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = (res.status as jest.Mock).mock.results[0].value.json.mock.calls[0][0];
    expect(payload.erased).toBe(true);
    expect(payload.zid).toBe(12);
    expect(payload.counts.comments).toBe(3);
    expect(deleted).toContain("votes");
    expect(deleted).toContain("participants");
    expect(deleted).toContain("comments");
    expect(deleted[deleted.length - 1]).toBe("conversations");
    // Children before parents.
    expect(deleted.indexOf("comments")).toBeLessThan(deleted.indexOf("participants"));
    expect(deleted.indexOf("votes")).toBeLessThan(deleted.indexOf("conversations"));
  });

  it("is idempotent when the conversation no longer exists", async () => {
    const client = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes("SELECT zid FROM zinvites")) return { rows: [] };
        return { rows: [] };
      }),
    };
    mocks.withTransaction.mockImplementation(async (fn: any) => fn(client));
    const res = createRes();

    await handle_POST_internal_conversations_erase(
      { headers: {}, body: { conversation_id: "missing" } } as any,
      res
    );

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = (res.status as jest.Mock).mock.results[0].value.json.mock.calls[0][0];
    expect(payload).toEqual({ success: true, erased: false, zid: null, counts: {} });
    expect(client.query).toHaveBeenCalledTimes(1);
  });
});
