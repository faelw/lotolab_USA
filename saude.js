// Falha (e o GitHub manda e-mail) quando algum jogo está há mais de 6 dias sem sorteio novo.
// Foi assim que o Millionaire for Life ficou meses parado sem ninguém notar.
const s = require('./data/status.json');
const LIMITE_DIAS = 6;
const ruins = Object.entries(s.games).filter(([, g]) => !g.ultimo || (Date.now() - Date.parse(g.ultimo)) / 864e5 > LIMITE_DIAS);
for (const [id, g] of Object.entries(s.games)) if (g.erro) console.log(`⚠️  ${id}: ${g.erro}`);
if (ruins.length) {
  console.error('❌ Sem atualização:', ruins.map(([id, g]) => `${id} (último: ${g.ultimo})`).join(', '));
  process.exit(1);
}
console.log('✅ Todos os jogos em dia.');
