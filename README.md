# Word Versus

A head-to-head five-letter word duel. Everyone in a room gets the same secret word and plays guess for guess, so nobody races ahead. Each row is revealed to both players only once both have locked it in, so nobody can play off the other's result.

**Play:** https://colbyco.github.io/word-versus/

- No login: your player identity is a key kept in your browser (Settings shows it if you want to move devices).
- Head-to-head wins / ties / losses against each rival, plus your all-time guess spread.
- A nudge (toast, soft chime) when your rival answers; switch it off in Settings.
- Spectator mode: "Watch" on the home page, or add `&watch=1` to a room link, shows every board with letters, read-only.
- When a round ends, a card slides in with the word's meaning and an example sentence (from Wiktionary data).
- "Next round" sweeps the board clean for everyone in the room.

## How it is built

Static site (`index.html`, `style.css`, `app.js`, `words.js`) hosted on GitHub Pages. Game state lives in Postgres on Supabase: every table is locked with row level security and reached only through the `wv_*` functions in `db/schema.sql`, so the answer never reaches a browser before that player has finished. Supabase Realtime broadcast tells the other players to refresh; a 4 second poll is the fallback.

`db/answers.txt` is the answer pool, loaded into `wv_answers`. Guess validation uses the word list in `words.js` (from the MIT-licensed `an-array-of-english-words` package).
