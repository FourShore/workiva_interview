// Simulates a source system coming back online, for local use.
// It releases the scripted messages in public/data/sim_updates.json into
// public/data/updates.json one at a time. The board polls that file like a real feed.
//
// Usage: npm run simulate            (one message every 4 seconds)
//        npm run simulate -- 1.5     (seconds between messages)
//        npm run simulate -- reset   (empty the feed file and exit)
// Run `npm start` in another terminal and open http://localhost:8000/?poll=2
import { readFileSync, writeFileSync } from 'node:fs';

const file = (name) => new URL(`../public/data/${name}`, import.meta.url);
const write = (updates) => writeFileSync(file('updates.json'), `${JSON.stringify({ updates }, null, 2)}\n`);
const reset = () => write([]);

const arg = process.argv[2];
if (arg === 'reset') {
  reset();
  console.log('Feed file emptied.');
  process.exit(0);
}

const seconds = Number(arg) > 0 ? Number(arg) : 4;
const { updates } = JSON.parse(readFileSync(file('sim_updates.json'), 'utf8'));
let sent = 0;
reset();
console.log(`Releasing ${updates.length} updates, one every ${seconds}s. Ctrl+C stops and empties the feed file.`);

const timer = setInterval(() => {
  sent += 1;
  write(updates.slice(0, sent));
  console.log(`${String(sent).padStart(2)}/${updates.length}  ${updates[sent - 1].note ?? updates[sent - 1].type}`);
  if (sent === updates.length) {
    clearInterval(timer);
    console.log('Done. The feed file keeps the full script. Run `npm run simulate -- reset` to empty it.');
  }
}, seconds * 1000);

process.on('SIGINT', () => {
  clearInterval(timer);
  reset();
  console.log('\nStopped. Feed file emptied.');
  process.exit(0);
});
