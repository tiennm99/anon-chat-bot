# Known issues

- **Duplicate copies after a retry.** Delivery is at least once. A copy sent
  as two parts (header, then content) is retried from the first part, so a
  recipient can get the header twice. A copy whose send went through but
  whose invocation died before marking it is sent again after the lease.
- **A tail waits for the next update.** There is no cron. Copies that do not
  fit one invocation's budget, or that wait out a 429, are sent only when the
  next update arrives or someone runs `npx tgcloud run endpoints/drain '{}'`.
  After an hour they expire.
- **A post without copies.** If an invocation dies after storing a post but
  before queueing its copies, and Telegram does not resend the update, the
  post is in `/messages` but nobody gets it. A resent update queues the copies
  then.
- **No notice when a member who already left is banned.** Banning an active
  member tells the others they left. Banning a member who had stopped or
  blocked the bot tells nobody, since the others were told when they left.
- **A repeated reaction.** A resent message gets 👌 again; it is still stored,
  queued and counted once.
- **A hung Bot API call** can use up the rest of an invocation. Its claimed
  copies wait for the 60 s lease, and each reclaim counts as an attempt.
