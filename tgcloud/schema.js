import { table, integer, text, sql, primaryKey, check, index, uniqueIndex } from 'sdk/db';

// Bot-wide key/value settings: owner_id, throttle_until, last_error.
export const settings = table('settings', {
  key: text('key').primaryKey(),
  value: text('value'),
});

// One row per user who ever joined. The nickname key is the NFC lower-case
// name without the emoji and is unique across members. history is a JSON
// array of past nicknames, oldest first. rev guards compare-and-set updates.
export const members = table('members', {
  userId: integer('user_id').primaryKey(),
  status: text('status').notNull(),
  nickname: text('nickname').notNull(),
  emoji: text('emoji').notNull(),
  nicknameKey: text('nickname_key').notNull(),
  nicknameAt: integer('nickname_at').notNull().default(sql`(unixepoch())`),
  history: text('history').notNull().default('[]'),
  tgName: text('tg_name'),
  joinedAt: integer('joined_at').notNull().default(sql`(unixepoch())`),
  statusAt: integer('status_at').notNull().default(sql`(unixepoch())`),
  rev: integer('rev').notNull().default(0),
}, (t) => ({
  statusCheck: check('chk_members_status', sql`status IN ('active','stopped','blocked','banned')`),
  nicknameKeyIdx: uniqueIndex('uidx_members_nickname_key').on(t.nicknameKey),
  statusIdx: index('idx_members_status').on(t.status),
}));

// Relayed messages and join/leave notices, kept for the /messages backlog.
// The unique source pair makes a redelivered update store nothing twice;
// notices have NULL source ids, which SQLite treats as distinct.
export const posts = table('posts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  kind: text('kind').notNull(),
  authorId: integer('author_id').notNull(),
  srcChatId: integer('src_chat_id'),
  srcMessageId: integer('src_message_id'),
  text: text('text'),
  entities: text('entities'),
  fileKind: text('file_kind'),
  fileId: text('file_id'),
  headerName: text('header_name'),
  headerEmoji: text('header_emoji'),
  noticeHtml: text('notice_html'),
  createdAt: integer('created_at').notNull().default(sql`(unixepoch())`),
}, (t) => ({
  kindCheck: check('chk_posts_kind', sql`kind IN ('msg','notice')`),
  sourceIdx: uniqueIndex('uidx_posts_source').on(t.srcChatId, t.srcMessageId),
  kindIdx: index('idx_posts_kind_id').on(t.kind, t.id),
}));

// One copy of a post owed to one recipient. Queries that should use a
// partial index must repeat its predicate word for word as an AND term:
// open rows use state IN ('pending','sending'), finished rows use
// state NOT IN ('pending','sending').
export const deliveries = table('deliveries', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  postId: integer('post_id').notNull(),
  recipientId: integer('recipient_id').notNull(),
  state: text('state').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  notBefore: integer('not_before').notNull().default(0),
  claimedAt: integer('claimed_at'),
  doneAt: integer('done_at'),
}, (t) => ({
  stateCheck: check(
    'chk_deliveries_state',
    sql`state IN ('pending','sending','sent','skipped','failed','expired')`,
  ),
  postRecipientIdx: uniqueIndex('uidx_deliveries_post_recipient').on(t.postId, t.recipientId),
  openIdx: index('idx_deliveries_open')
    .on(t.recipientId, t.id)
    .where(sql`state IN ('pending','sending')`),
  doneIdx: index('idx_deliveries_done')
    .on(t.doneAt)
    .where(sql`state NOT IN ('pending','sending')`),
  stateIdx: index('idx_deliveries_state').on(t.state),
}));

// Update ids already handled, so a redelivered update runs at most once.
export const processedUpdates = table('processed_updates', {
  updateId: integer('update_id').primaryKey(),
  at: integer('at').notNull().default(sql`(unixepoch())`),
});

// Per-day usage counters for /stats. day is the local date (YYYY-MM-DD);
// sub is the command name, or '' for chat.
export const usage = table('usage', {
  day: text('day').notNull(),
  userId: integer('user_id').notNull(),
  kind: text('kind').notNull(),
  sub: text('sub').notNull().default(''),
  count: integer('count').notNull().default(0),
}, (t) => ({
  pk: primaryKey({ columns: [t.day, t.userId, t.kind, t.sub] }),
  kindCheck: check('chk_usage_kind', sql`kind IN ('chat','command')`),
}));
