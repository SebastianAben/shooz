import { NextRequest } from "next/server";
import { expect, it } from "vitest";
import { GET } from "@/app/api/leaderboards/[board]/route";

const get = (board: string, query = "") =>
  GET(new NextRequest(`http://localhost:3000/api/leaderboards/${board}${query}`), { params: Promise.resolve({ board }) });

it.each([
  ["players", "", 404, "BOARD_NOT_FOUND"],
  ["daily", "?offset=-1", 400, "INVALID_OFFSET"],
  ["daily", "?offset=500", 400, "INVALID_OFFSET"],
  ["daily", "?offset=1.5", 400, "INVALID_OFFSET"],
  ["daily", "?offset=26", 400, "INVALID_OFFSET"],
  // The tests run without DATABASE_URL.
  ["weekly", "?offset=25", 503, "RANKINGS_OFF"],
])("answers %s%s with %i %s", async (board, query, status, code) => {
  const response = await get(board, query);
  expect(response.status).toBe(status);
  expect((await response.json()).error.code).toBe(code);
});
