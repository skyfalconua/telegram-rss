## Local development

```bash
echo 'API_KEY=change-me' > .dev.vars
./deploy.sh d1 execute telegram-rss --local --file=src/schema.sql
./deploy.sh dev
```

Open `http://localhost:8787/` to use the interactive page against your local instance.

## D1 maintenance

```bash
# Regenerate a channel's feed token (omit WHERE to regenerate all)
./deploy.sh d1 execute telegram-rss --remote \
  --command "UPDATE channels SET feed_token = lower(hex(randomblob(16))) WHERE key = 'telegram'"

# Inspect stored post counts
./deploy.sh d1 execute telegram-rss --remote \
  --command "SELECT chan, COUNT(*) AS posts, MAX(date) AS newest FROM posts GROUP BY chan"

# Delete channels idle longer than 180 days with no remaining posts
./deploy.sh d1 execute telegram-rss --remote --command "DELETE FROM channels
WHERE updated_at < (strftime('%s', 'now') - 180 * 86400) * 1000
  AND NOT EXISTS (SELECT 1 FROM posts WHERE posts.chan = channels.key)"
```

Live logs: `./deploy.sh tail`.
