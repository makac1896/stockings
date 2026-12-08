// Monte Carlo of how many prizes ~50 players take under the core rules. P_CLEAR is an ASSUMPTION about people.
//   node tests/sim.js
const P_CLEAR = [0.85, 0.60, 0.30, 0.12];   // chance a typical player finds the chocolate in round 1..4
const GUM = [1, 1, 2, 3, 0], BAR = [0, 0, 0, 0, 1], PLAYS = 3, N = 200000, PLAYERS = 50;
const play = () => { let c = 0; while (c < 4 && Math.random() < P_CLEAR[c]) c++; return c; };
let g = 0, b = 0;
for (let i = 0; i < N; i++) { let best = 0; for (let k = 0; k < PLAYS; k++) best = Math.max(best, play()); g += GUM[best]; b += BAR[best]; }
console.log(`per player: ${(g / N).toFixed(2)} gummies, ${(b / N).toFixed(2)} bars`);
console.log(`${PLAYERS} players: about ${Math.round(g / N * PLAYERS)} gummies (stock 100), ${Math.round(b / N * PLAYERS)} bars (stock 18)`);
