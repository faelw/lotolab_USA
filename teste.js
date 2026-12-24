// Testes do motor, com trechos REAIS das respostas de cada fonte (capturados em 24/12/2026). Não usa rede.
const assert = require('assert');
const m = require('./index.js');
const jogo = (id) => m.JOGOS.find((g) => g.id === id);
const ok = (id, l) => m.normalizar(jogo(id), l);

// Califórnia
const ca = (nums, extra, data, num) => ({ PreviousDraws: [{ DrawNumber: num || 1, DrawDate: `${data}T08:00:00`,
  WinningNumbers: Object.fromEntries([...nums.map((n) => ({ Number: String(n), IsSpecial: false })), ...(extra ? [{ Number: String(extra), IsSpecial: true }] : [])].map((b, i) => [i, b])) }] });
assert.deepStrictEqual(ok('ca_superlotto', m.lerCalifornia(ca([9, 19, 21, 32, 33], 3, '2026-12-23'))[0]),
  { date: '2026-12-23', numbers: ['09', '19', '21', '32', '33'], extra: '03' });
assert.deepStrictEqual(ok('ca_fantasy5', m.lerCalifornia(ca([3, 18, 23, 29, 39], null, '2026-12-23'))[0]).numbers, ['03', '18', '23', '29', '39']);
assert.deepStrictEqual(ok('ca_daily4', m.lerCalifornia(ca([4, 1, 0, 9], null, '2026-12-23'))[0]).numbers, ['4', '1', '0', '9'], 'pick mantém a ordem');

// Massachusetts: 8381 é o do meio-dia e 8382 o da noite; no dia 24 só saiu o do meio-dia
const ma = m.lerMassachusetts({ winningNumbers: [
  { drawDate: '2026-12-22', drawNumber: 8380, winningNumbers: [9, 11, 13, 32, 33], status: 'COMPLETE' },
  { drawDate: '2026-12-22', drawNumber: 8379, winningNumbers: [3, 7, 13, 19, 25], status: 'COMPLETE' },
  { drawDate: '2026-12-23', drawNumber: 8381, winningNumbers: [1, 2, 12, 25, 33], status: 'COMPLETE' },
  { drawDate: '2026-12-23', drawNumber: 8382, winningNumbers: [3, 5, 15, 19, 21], status: 'COMPLETE' },
  { drawDate: '2026-12-24', drawNumber: 8383, winningNumbers: [1, 2, 3, 4, 5], status: 'COMPLETE' }] });
const s = m.rotularSessoes(ma, { doisDesde: '2025-07-20' });
assert.deepStrictEqual(s.map((x) => `${x.date.slice(8)}${x.session[0]}${x.ordem}`), ['22m8379', '22e8380', '23m8381', '23e8382', '24m8383']);
assert.strictEqual(m.rotularSessoes([{ date: '2025-01-02', ordem: 1 }, { date: '2025-01-03', ordem: 2 }], { doisDesde: '2025-07-20' })[1].session, 'evening');

// Nova Jersey: tira Bullseye e multiplicador; a data é a do calendário de NY
const nj = m.lerNovaJersey({ draws: [{ drawTime: 1798002000000, results: [{ primary: ['2', '10', '25', '26', '32', 'B-25', 'M-02'], drawType: 'Regular' }] }] }, 5, false);
assert.deepStrictEqual(ok('nj_cash5', nj[0]), { date: '2026-12-23', numbers: ['02', '10', '25', '26', '32'] });
const p4 = m.lerNovaJersey({ draws: [{ name: 'EVENING', drawTime: 1798002000000, results: [{ primary: ['FB-6', '6992', '6692'], drawType: 'FIREBALL' }, { primary: ['6992'], drawType: 'Regular' }] }] }, 4, true);
assert.deepStrictEqual(ok('nj_pick4', p4[0]), { date: '2026-12-23', numbers: ['6', '9', '9', '2'], session: 'evening' });

// Texas
const tx = m.lerTexas('Texas Two Step,5,18,2001,9,10,22,13,1\r\nTexas Two Step,2,16,2026,1,34,22,29,6\r\nTexas Two Step,2,26\r\n', 4, true, '2001-05-01');
assert.deepStrictEqual(tx.map((l) => ok('tx_two_step', l)), [
  { date: '2001-05-18', numbers: ['09', '10', '13', '22'], extra: '01' }, { date: '2026-02-16', numbers: ['01', '22', '29', '34'], extra: '06' }]);
assert.strictEqual(m.lerTexas('Lotto Texas,11,14,1992,13,16,22,29,32,36', 6, false, '2006-04-26').length, 0, 'matriz antiga fica fora');

// powerball.com: só aceita o jogo pedido (o site troca pela Powerball quando não reconhece)
const pb = (gc, d, txt) => `<a class="card" href="https://www.powerball.com/draw-result?gc=${gc}&amp;date=${d}"><h5>${txt[0]}</h5>${txt[1].map((n) => `<div>${n}</div>`).join('\n')}<span>${txt[2]}</span></a>`;
const html = pb('lotto-america', '2026-12-23', ['Wed, Dec 23, 2026', [2, 13, 16, 20, 31, 5], 'All Star Bonus 2x']) + pb('powerball', '2026-12-23', ['Wed, Dec 23, 2026', [31, 41, 46, 55, 64, 19], 'Power Play 2x']);
assert.deepStrictEqual(m.lerPowerballCom(html, 'lotto-america', 6), [{ data: '2026-12-23', nums: [2, 13, 16, 20, 31, 5] }]);
assert.deepStrictEqual(m.lerPowerballCom(html, 'powerball', 6)[0].nums, [31, 41, 46, 55, 64, 19]);
assert.deepStrictEqual(m.lerDakotaDoNorte('<td>1/7/2026</td><td>3-18-25-45-50</td><td>4</td><td>2</td><td>$12,080,000</td>'), [{ date: '2026-01-07', numbers: [3, 18, 25, 45, 50], extra: 4 }]);

// Prêmios
assert.strictEqual(m.jackpotPowerballCom('<h4>Estimated Jackpot</h4> <span>$89 Million</span><span>$37.6 Million</span>', 10e6), '$89 Million');
assert.strictEqual(m.jackpotPowerballCom('Estimated Jackpot $5 Million', 10e6), null, 'valor implausível é recusado');
assert.strictEqual(m.jackpotLotteryUsa('<p>Next est. jackpot</p><b>$26.05 Million</b>', 1e5), '$26.05 Million');
assert.strictEqual(m.jackpotLotteryUsa('Next est. jackpot $475,000', 1e5), '$475,000');
assert.strictEqual(m.dinheiro(90000000), '$90 Million');
assert.strictEqual(m.dinheiro(627000), '$627,000');
assert.strictEqual(m.premioValido('$89 Million$37.6 Million'), null);

// Validação e junção
assert.strictEqual(ok('tx_cash5', { date: '2026-12-22', numbers: [1, 2, 3, 4, 36] }), null, 'fora da faixa');
assert.strictEqual(ok('tx_cash5', { date: '2026-12-22', numbers: [1, 2, 3, 4, 4] }), null, 'repetido');
assert.strictEqual(ok('lotto_america', { date: '2026-12-22', numbers: [1, 2, 3, 4, 5] }), null, 'sem a bola extra');
const h = m.juntar([{ date: '2026-12-22', numbers: ['a'] }], [{ date: '2026-12-23', session: 'midday', numbers: ['b'] }, { date: '2026-12-23', session: 'evening', numbers: ['c'] }, { date: '2026-12-22', numbers: ['a'] }]);
assert.deepStrictEqual(h.map((x) => x.numbers[0]), ['c', 'b', 'a']);

// Jogos antigos: junta o sorteio da noite que o data.ny.gov ainda não tem
const y = m.juntarNY(jogo('powerball'), [{ draw_date: '2026-12-21T00:00:00.000', winning_numbers: '03 06 10 28 52 08' }],
  [{ draw_date: '2026-12-23T00:00:00.000', winning_numbers: '31 41 46 55 64 19' }, { draw_date: '2026-12-21T00:00:00.000', winning_numbers: '03 06 10 28 52 08' }]);
assert.strictEqual(y.length, 2);
assert.deepStrictEqual(m.resumo(jogo('powerball'), y), { date: '2026-12-23T00:00:00.000', numbers: ['31', '41', '46', '55', '64'], extra: '19', session: null });
assert.strictEqual(m.resumo(jogo('millionaire_for_life'), [{ draw_date: '2026-12-23T00:00:00.000', winning_numbers: '04 08 36 38 58', mill_ball: '1' }]).extra, '01');
assert.strictEqual(m.juntarNY(jogo('take5'), [{ draw_date: '2026-12-24T00:00:00.000', midday_winning_numbers: '02 07 13 18 20' }], []).length, 1);

// Zero à esquerda cortado pela fonte (caso real de 23/12/2026: 0-4-5-9)
const z = m.juntarNY(jogo('win_4'), [{ draw_date: '2026-12-23T00:00:00.000', midday_win_4: '7298', evening_win_4: '459' }], []);
assert.strictEqual(z[0].evening_win_4, '0459');
assert.strictEqual(m.juntarNY(jogo('numbers'), [{ draw_date: '2026-12-11T00:00:00.000', midday_daily: '7' }], [])[0].midday_daily, '007');

// Histórico completo
const conv = (id, d) => m.linhasNY(jogo(id), d).map((l) => ok(id, l)).filter(Boolean);
assert.deepStrictEqual(conv('powerball', [{ draw_date: '2026-12-23T00:00:00.000', winning_numbers: '31 41 46 55 64 19' }, { draw_date: '2015-10-03T00:00:00.000', winning_numbers: '06 26 33 44 46 04' }]),
  [{ date: '2026-12-23', numbers: ['31', '41', '46', '55', '64'], extra: '19' }], 'regra antiga fica fora');
assert.strictEqual(conv('mega_millions', [{ draw_date: '2024-01-02T00:00:00.000', winning_numbers: '01 02 03 04 05', mega_ball: '25' }])[0].extra, '25');
const w = conv('win_4', [{ draw_date: '2026-12-23T00:00:00.000', midday_win_4: '7298', evening_win_4: '459' }]);
assert.deepStrictEqual(w.map((x) => x.numbers.join('') + x.session[0]), ['0459e', '7298m']);
const ida = m.desempacotar(jogo('win_4'), JSON.parse(m.empacotar(jogo('win_4'), w, true)));
assert.deepStrictEqual(ida.map((x) => [x.numbers.join(''), x.session || 'evening']), [['0459', 'evening'], ['7298', 'midday']]);
assert.ok(m.JOGOS.every((g) => g.completo || g.estado === 'CA'), 'só a Califórnia não oferece o histórico inteiro');

assert.strictEqual(new Set(m.JOGOS.map((g) => g.id)).size, m.JOGOS.length);
console.log(`✅ Motor ok — ${m.JOGOS.length} jogos`);
