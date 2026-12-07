// Monte Carlo of how many chocolates a player ends up with under the rules in schema.sql.
// The two arrays below are ASSUMPTIONS about people, not facts: tweak them and re-run.
//   node tests/sim.js
const P_CLEAR = [0.90, 0.78, 0.60, 0.38, 0.24, 0.15]; // chance a typical player finds the chocolate in round 1..6
const P_GREED = { 3: 0.70, 4: 0.50, 5: 0.35 };        // chance they risk it instead of cashing out after clearing round 3, 4, 5
const LADDER = [0, 0, 1, 2, 4, 8, 9], CAP = 9, PLAYS = 3, JACKPOT = 0.0001, JACKPOT_ON = true, N = 400000;

function play() {                                       // returns chocolates banked in one play
  let c = 0;
  for (let r = 1; r <= 6; r++) {
    if (Math.random() >= P_CLEAR[r - 1]) return c >= 3 ? 0 : LADDER[c];    // miss: bonus rounds lose everything
    c = r;
    if (r === 6) return JACKPOT_ON && Math.random() < JACKPOT ? 18 : 9;
    if (r >= 3 && Math.random() >= P_GREED[r]) return LADDER[c];            // cash out
  }
}
const hist = {}; let total = 0;
for (let i = 0; i < N; i++) {
  let sum = 0;
  for (let k = 0; k < PLAYS; k++) { const g = play(); sum = g === 18 ? 18 : Math.max(sum, Math.min(CAP, g)); if (sum === 18) break; }
  if (sum === 0) sum = 1;                                // participation chocolate
  hist[sum] = (hist[sum] || 0) + 1; total += sum;
}
console.log(`chocolates per player (${N} simulated players, ${PLAYS} plays each)`);
Object.keys(hist).map(Number).sort((a, b) => a - b).forEach(k => console.log(String(k).padStart(2), (hist[k] / N * 100).toFixed(2).padStart(6) + '%  ' + '#'.repeat(Math.round(hist[k] / N * 80))));
console.log('average per player:', (total / N).toFixed(2), '   so 100 players need about', Math.round(total / N * 100), 'chocolates');
