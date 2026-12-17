import type * as generated from "./app-server/v2";

/**
 * The pages of `thread/turns/list` and `thread/items/list` as the adapter reads them. Codex 0.178 can replace
 * inline images with references (`deferImages`) and omit saved output (`deferOutput`). The adapter asks for
 * neither, so a page holds whole items.
 */
export type ThreadTurnsListTurn = Omit<generated.ThreadListTurn, "items"> & {items: generated.ThreadItem[]};
export type ThreadTurnsListResponse = Omit<generated.ThreadTurnsListResponse, "data"> & {data: ThreadTurnsListTurn[]};
export type ThreadItemsListResponse = Omit<generated.ThreadItemsListResponse, "data"> & {data: generated.ThreadItemEntry[]};
