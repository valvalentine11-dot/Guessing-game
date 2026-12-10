# GuessLive — Live Guessing Game

A real-time multiplayer guessing game with a chat interface. Built with Node.js, Express and Socket.io.

## Run

```bash
npm install
npm start          # http://localhost:3000
npm test           # end-to-end game flow test
```

Open in several browser tabs (or devices) to play. Set the port with `PORT=4000 npm start`.

## How to play

1. Enter a name and **Create game**. You become the **Game Master** and get a 6-character code (click the code to copy an invite link).
2. Friends enter the code and **Join**. Everyone sees the player count and scoreboard.
3. The Game Master sets a **question**, an **answer** and a time limit (default 60s), then presses **Start game**. At least **3 players** (Game Master included) are needed.
4. During the round, each player gets **3 guesses**, typed in the chat box. No one can join while a round is running.
5. The round ends when:
   - **Someone guesses right:** they get **+10 points** and see "You have won!". Everyone else sees the winner and the answer, and guessing stops.
   - **Time runs out:** no winner, no points, and the answer is shown to everyone.
6. The Game Master role then passes to the next player, who sets the next question.
7. The session is deleted when every player has left.

## Validation

All rules are enforced on the server, with the same checks repeated in the browser for quick feedback.

- **Names:** 2–20 characters (letters, numbers, spaces, `_ . ' -`). Names must be unique within a session (case-insensitive).
- **Session code:** exactly 6 letters/numbers. Joining fails if the session doesn't exist, is in progress or is full (20 players max).
- **Question:** 5–200 characters. **Answer:** 1–50 characters. The question can't contain the answer. **Duration:** a whole number from 15 to 300 seconds.
- **Guesses:** 1–50 characters. Matching ignores case and extra spaces. The Game Master can't guess. A player can't guess more than 3 times, after time runs out, or after the round ends.
- **Chat:** messages are limited to 300 characters. During a round, the Game Master's messages are blocked if they contain the answer.
- **Who can act:** only the Game Master can set a question or start the game. A round needs at least 3 players.
- **Privacy:** the answer is never sent to players until the round ends.
- **Safety:** all text is shown with `textContent`, so names and messages can't inject HTML.

## Extra behaviours

- If **every guesser uses all 3 attempts**, the round ends early with no winner.
- If the **Game Master leaves mid-round**, the round ends with no winner, the answer is revealed, and the next player becomes Game Master.
- If the Game Master leaves while waiting, the next player becomes Game Master.

## Structure

```
server.js           game server (sessions, rules, timers)
public/index.html   chat-style client (vanilla JS)
test/game.test.js   end-to-end test using socket.io-client
```

State is kept in memory, so restarting the server clears all sessions. A page refresh counts as leaving.
