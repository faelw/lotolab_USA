// =============================================================================
// MOTOR DE DADOS — LotoLab USA  (Node 18+, sem dependências)
//
//  • Lê só fontes oficiais das loterias (o jackpot de alguns jogos vem do lotteryusa.com).
//  • Cada jogo é independente: se uma fonte cair, os outros seguem e o arquivo antigo é mantido.
//  • Tudo é validado (quantidade, faixa e repetição) antes de gravar.
//  • O histórico ACUMULA: cada execução junta os sorteios novos aos que já estavam no arquivo.
//
//  data/latest_all.json        resumo de todos os jogos (último sorteio + prêmio)
//  data/<id>/history.json      histórico (jogos antigos: formato do data.ny.gov; novos: normalizado)
//  data/<id>/completo.json     TODOS os sorteios da regra atual do jogo (só o app novo lê, sob demanda)
//  data/<id>/recentes.json     só os últimos sorteios (download diário do app)
//  data/status.json            saúde de cada fonte (o workflow avisa quando algo para de atualizar)
// =============================================================================
const fs = require('fs').promises;
const path = require('path');

const PASTA = path.join(__dirname, 'data');
const MAX_SORTEIOS = 1000;      // jogos novos (normalizados)
const RECENTES = 90;            // sorteios em recentes.json
const LIMITE_NY = 600;          // jogos antigos (dias de histórico)
const AGENTE = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36';

const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const dois = (n) => String(n).padStart(2, '0');

// ----------------------------------------------------------------------------- rede
async function baixar(url, { json = false, tentativas = 2, timeout = 25000 } = {}) {
  let erro;
  for (let i = 0; i < tentativas; i++) {
    try {
      const r = await fetch(url, {
        headers: { 'User-Agent': AGENTE, Accept: json ? 'application/json' : '*/*', 'Accept-Language': 'en-US,en;q=0.8' },
        signal: AbortSignal.timeout(timeout),
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const texto = await r.text();
      return json ? JSON.parse(texto) : texto;
    } catch (e) {
      erro = e;
      if (i < tentativas - 1) await espera(1500);
    }
  }
  throw new Error(`${new URL(url).host}: ${erro.message}`);
}

/** HTML -> texto corrido (sem scripts, estilos e tags). */
function textoDe(html) {
  return html
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/g, ' ')
    .replace(/&#36;|&dollar;/g, '$')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

// ----------------------------------------------------------------------------- prêmios
/** 5050000 -> "$5.05 Million" · 627000 -> "$627,000" */
function dinheiro(v) {
  if (!Number.isFinite(v) || v <= 0) return null;
  const limpo = (x) => String(Number(x.toFixed(2)));
  if (v >= 1e9) return `$${limpo(v / 1e9)} Billion`;
  if (v >= 1e6) return `$${limpo(v / 1e6)} Million`;
  return `$${Math.round(v).toLocaleString('en-US')}`;
}

/** "$2.93 Million" / "$475,000" -> número em dólares (null se não reconhecer). */
function valorEmDolares(numero, unidade) {
  const n = Number(String(numero).replace(/,/g, ''));
  if (!Number.isFinite(n) || n <= 0) return null;
  const u = (unidade || '').toLowerCase();
  return u.startsWith('b') ? n * 1e9 : u.startsWith('m') ? n * 1e6 : n;
}

/** Primeiro valor depois de "Estimated Jackpot" (powerball.com). Ignora o "Cash Value", que vem depois. */
function jackpotPowerballCom(html, minimo) {
  const m = textoDe(html).match(/Estimated Jackpot:?\s*\$\s*([\d.,]+)\s*(Million|Billion)?/i);
  const v = m ? valorEmDolares(m[1], m[2]) : null;
  return v && v >= minimo ? dinheiro(v) : null;
}

/** "Next est. jackpot $26.05 Million" (lotteryusa.com). */
function jackpotLotteryUsa(html, minimo) {
  const t = textoDe(html);
  const m = t.match(/Next\s+est\.?\s*jackpot:?\s*\$\s*([\d.,]+)\s*(Million|Billion)?/i)
    || t.match(/Current\s+est\.?\s*jackpot:?\s*\$\s*([\d.,]+)\s*(Million|Billion)?/i);
  const v = m ? valorEmDolares(m[1], m[2]) : null;
  return v && v >= minimo ? dinheiro(v) : null;
}

const deLotteryUsa = (caminho, minimo) => async () =>
  jackpotLotteryUsa(await baixar(`https://www.lotteryusa.com/${caminho}/`), minimo);

// ----------------------------------------------------------------------------- leitores
/** powerball.com/previous-results: cada sorteio é um link com gc=<jogo>&date=<data>. */
function lerPowerballCom(html, gc, qtdNumeros) {
  const out = [];
  const re = /<a\b[^>]*href="([^"]*draw-result[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(html))) {
    const href = m[1].replace(/&amp;/g, '&');
    const jogo = (href.match(/[?&]gc=([\w-]+)/) || [])[1];
    const data = (href.match(/[?&]date=(\d{4}-\d{2}-\d{2})/) || [])[1];
    if (jogo !== gc || !data) continue; // o site cai na Powerball quando não reconhece o jogo
    const depois = textoDe(m[2]).replace(/^.*?\b20\d\d\b/, ' ');
    const nums = (depois.match(new RegExp(`^\\s*((?:\\d{1,2}\\s+){${qtdNumeros - 1}}\\d{1,2})(?!\\d)`)) || [])[1];
    if (nums) out.push({ data, nums: nums.trim().split(/\s+/).map(Number) });
  }
  return out;
}

/** lottery.nd.gov: "1/7/2026 3-18-25-45-50 4 2 $12,080,000" (Lotto America, ano corrente). */
function lerDakotaDoNorte(html) {
  const out = [];
  const re = /(\d{1,2})\/(\d{1,2})\/(20\d\d)\s+(\d{1,2}(?:\s*-\s*\d{1,2}){4})\s+(\d{1,2})\s+\d/g;
  const t = textoDe(html);
  let m;
  while ((m = re.exec(t))) {
    out.push({ date: `${m[3]}-${dois(m[1])}-${dois(m[2])}`, numbers: m[4].split('-').map(Number), extra: Number(m[5]) });
  }
  return out;
}

/** CSV do Texas: "Texas Two Step,12,21,2026,23,27,35,21,10" (mês, dia, ano, números...). */
function lerTexas(csv, qtd, temExtra, desde) {
  const out = [];
  for (const linha of csv.split(/\r?\n/)) {
    const c = linha.split(',');
    if (c.length < 4 + qtd + (temExtra ? 1 : 0)) continue;
    const date = `${c[3]}-${dois(c[1])}-${dois(c[2])}`;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < desde) continue;
    const n = c.slice(4, 4 + qtd).map(Number);
    out.push({ date, numbers: n, ...(temExtra ? { extra: Number(c[4 + qtd]) } : {}) });
  }
  return out;
}

/**
 * Jogos com dois sorteios por dia em que a fonte não diz qual é qual: no mesmo dia, o de número menor é o do
 * meio-dia. Dia com um só sorteio: se é o mais recente, a noite ainda não saiu; se é o mais antigo da página,
 * pode estar cortado (descarta); nos demais (antes de existirem dois sorteios) é o da noite.
 */
function rotularSessoes(linhas, { doisDesde = '0000-00-00' } = {}) {
  const porDia = new Map();
  for (const l of linhas) {
    if (!porDia.has(l.date)) porDia.set(l.date, []);
    porDia.get(l.date).push(l);
  }
  const dias = [...porDia.keys()].sort();
  const out = [];
  dias.forEach((d, i) => {
    const s = porDia.get(d).sort((a, b) => a.ordem - b.ordem);
    if (s.length >= 2) {
      out.push({ ...s[0], session: 'midday' }, { ...s[s.length - 1], session: 'evening' });
    } else if (d < doisDesde) {
      out.push({ ...s[0], session: 'evening' });
    } else if (i === dias.length - 1) {
      out.push({ ...s[0], session: 'midday' });
    } else if (i > 0) {
      out.push({ ...s[0], session: 'evening' });
    }
  });
  return out;
}

function lerCalifornia(j) {
  return (j.PreviousDraws || []).map((d) => {
    const bolas = Object.keys(d.WinningNumbers || {}).sort((a, b) => a - b).map((k) => d.WinningNumbers[k]);
    const especial = bolas.find((b) => b.IsSpecial);
    return {
      date: String(d.DrawDate).slice(0, 10),
      ordem: d.DrawNumber,
      numbers: bolas.filter((b) => !b.IsSpecial).map((b) => Number(b.Number)),
      ...(especial ? { extra: Number(especial.Number) } : {}),
    };
  });
}

function lerMassachusetts(j) {
  return (j.winningNumbers || [])
    .filter((d) => d.status === 'COMPLETE' && Array.isArray(d.winningNumbers))
    .map((d) => ({ date: d.drawDate, ordem: d.drawNumber, numbers: d.winningNumbers.map(Number), jackpot: d.jackpot }));
}

/** Data do calendário de Nova York de um instante em milissegundos. */
const dataET = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));

function lerNovaJersey(j, qtd, pick) {
  const out = [];
  for (const d of j.draws || []) {
    const reg = (d.results || []).find((r) => r.drawType === 'Regular');
    if (!reg || !Array.isArray(reg.primary)) continue;
    const base = pick
      ? (reg.primary.find((x) => /^\d+$/.test(x)) || '').split('').map(Number)
      : reg.primary.filter((x) => /^\d+$/.test(x)).map(Number); // fora: "B-25" (Bullseye) e "M-02" (multiplicador)
    if (base.length !== qtd) continue;
    out.push({ date: dataET(d.drawTime), numbers: base, ...(pick ? { session: /MID/i.test(d.name || '') ? 'midday' : 'evening' } : {}) });
  }
  return out;
}

// ----------------------------------------------------------------------------- buscas (rede + leitor)
const california = (idJogo) => async (atual) => {
  const paginas = atual.length >= 200 ? 1 : MAX_SORTEIOS / 50;
  const linhas = [];
  for (let p = 1; p <= paginas; p++) {
    let j;
    try {
      j = await baixar(`https://www.calottery.com/api/DrawGameApi/DrawGamePastDrawResults/${idJogo}/${p}/50`, { json: true });
    } catch (e) {
      if (p === 1) throw e;
      break;
    }
    const l = lerCalifornia(j);
    if (!l.length) break;
    linhas.push(...l);
    if (p === 1) linhas.proximoPremio = j.NextDraw && j.NextDraw.JackpotAmount;
    await espera(300);
  }
  return linhas;
};

const massachusetts = (idJogo, desde) => async (atual) => {
  const linhas = [];
  const fim = new Date();
  const ini = new Date(atual.length ? `${atual[0].date}T00:00:00Z` : `${desde}T00:00:00Z`);
  if (atual.length) ini.setUTCDate(ini.getUTCDate() - 7);
  for (let a = new Date(ini); a <= fim;) {
    const b = new Date(a);
    b.setUTCDate(b.getUTCDate() + 90);
    const f = (d) => d.toISOString().slice(0, 10);
    const j = await baixar(`https://www.masslottery.com/api/v1/draw-results/${idJogo}?draw_date_min=${f(a)}&draw_date_max=${f(b < fim ? b : fim)}`, { json: true });
    linhas.push(...lerMassachusetts(j));
    a = new Date(b);
    a.setUTCDate(a.getUTCDate() + 1);
    await espera(300);
  }
  return linhas;
};

const urlNJ = (nome, status, n, extra = '') => `https://www.njlottery.com/api/v1/draw-games/draws/page?game-names=${encodeURIComponent(nome)}&status=${status}&size=${n}&page=0${extra}`;
/** Sem date-from/date-to o site devolve só o último sorteio; por isso busca em janelas de 60 dias, de hoje para trás. */
const novaJersey = (nome, qtd, pick, desde = '2024-01-01') => async (atual) => {
  const DIA = 864e5;
  const inicio = atual.length >= 100 ? Date.now() - 15 * DIA : Date.parse(desde);
  const linhas = [];
  for (let fim = Date.now(); fim > inicio && linhas.length < MAX_SORTEIOS; fim -= 60 * DIA) {
    const ini = Math.max(inicio, fim - 60 * DIA);
    try {
      linhas.push(...lerNovaJersey(await baixar(urlNJ(nome, 'CLOSED', 500, `&date-from=${Math.round(ini)}&date-to=${Math.round(fim)}`), { json: true }), qtd, pick));
    } catch (e) {
      if (!linhas.length) throw e;
      break; // fica com o que já veio; a próxima execução completa
    }
    await espera(300);
  }
  if (!linhas.length) throw new Error('njlottery.com: sem sorteios');
  return linhas;
};
const premioNJ = (nome, minimo) => async () => {
  const j = await baixar(urlNJ(nome, 'OPEN', 1), { json: true });
  const v = ((j.draws || [])[0] || {}).estimatedJackpot / 100; // vem em centavos
  return v >= minimo ? dinheiro(v) : null;
};

const texas = (caminho, qtd, temExtra, desde) => async () =>
  lerTexas(await baixar(`https://www.texaslottery.com/export/sites/lottery/Games/${caminho}.csv`), qtd, temExtra, desde);

const ny = (dataset) => () => baixar(`https://data.ny.gov/resource/${dataset}.json?$limit=${LIMITE_NY}&$order=draw_date%20DESC`, { json: true });

/** O data.ny.gov só publica na manhã seguinte; o site da Powerball sai na mesma noite. */
const recentesPowerball = (gc, montar) => async () =>
  lerPowerballCom(await baixar(`https://www.powerball.com/previous-results?gc=${gc}`), gc, 6).map(montar);

async function dadosMegaMillions() {
  const xml = await baixar('https://www.megamillions.com/cmspages/utilservice.asmx/GetLatestDrawData');
  return JSON.parse(xml.slice(xml.indexOf('{'), xml.lastIndexOf('}') + 1).replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
}

// ----------------------------------------------------------------------------- histórico completo
/** Percorre [desde, hoje] em janelas de `dias`. Junta o que vier; `falhas` conta as janelas que não responderam. */
async function porJanelas(desde, dias, buscar) {
  const DIA = 864e5, linhas = [];
  let falhas = 0;
  for (let ini = Date.parse(desde); ini <= Date.now(); ini += dias * DIA) {
    try { linhas.push(...await buscar(ini, Math.min(ini + dias * DIA - 1, Date.now() + DIA))); } catch (e) { falhas++; }
    if (falhas >= 5) break; // o site está fora ou bloqueando: tenta de novo na próxima execução
    await espera(250);
  }
  return { linhas, falhas };
}
const isoDia = (ms) => new Date(ms).toISOString().slice(0, 10);
const inteiro = (linhas) => ({ linhas, falhas: 0 });

/** data.ny.gov inteiro -> linhas normalizadas. */
function linhasNY(g, brutas) {
  const out = [];
  const sep = (v) => { const t = String(v ?? '').trim(); return !t ? null : g.pick ? t.padStart(g.n, '0').split('').map(Number) : t.split(/\s+/).map(Number); };
  for (const d of brutas) {
    const date = String(d.draw_date || '').slice(0, 10);
    const [noite, dia] = { numbers: ['evening_daily', 'midday_daily'], win_4: ['evening_win_4', 'midday_win_4'], take5: ['evening_winning_numbers', 'midday_winning_numbers'] }[g.id] || ['winning_numbers'];
    const nums = sep(d[noite] || (g.id === 'take5' ? d.winning_numbers : null));
    if (nums) {
      const extra = g.bola ? (nums.length === g.n + 1 ? nums.pop() : Number(d.mega_ball ?? d.mill_ball)) : undefined;
      out.push({ date, numbers: nums, ...(g.bola ? { extra } : {}), ...(dia ? { session: 'evening' } : {}) });
    }
    const m = dia && sep(d[dia]);
    if (m) out.push({ date, numbers: m, session: 'midday' });
  }
  return out;
}
const completoNY = (dataset) => async (g) =>
  inteiro(linhasNY(g, await baixar(`https://data.ny.gov/resource/${dataset}.json?$limit=100000&$order=draw_date%20DESC`, { json: true, timeout: 90000 })));
const completoNJ = (nome, qtd, pick, desde) => () => porJanelas(desde, 60, async (a, b) =>
  lerNovaJersey(await baixar(urlNJ(nome, 'CLOSED', 500, `&date-from=${a}&date-to=${b}`), { json: true }), qtd, pick));
const completoMA = (idJogo, desde) => () => porJanelas(desde, 90, async (a, b) =>
  lerMassachusetts(await baixar(`https://www.masslottery.com/api/v1/draw-results/${idJogo}?draw_date_min=${isoDia(a)}&draw_date_max=${isoDia(b)}`, { json: true })));
/** A página traz no máximo 30 sorteios: janelas de 56 dias (24 sorteios). */
const completoLottoAmerica = () => porJanelas('2022-07-20', 56, async (a, b) =>
  lerPowerballCom(await baixar(`https://www.powerball.com/previous-results?gc=lotto-america&sd=${isoDia(a)}&ed=${isoDia(b)}`), 'lotto-america', 6)
    .map((x) => ({ date: x.data, numbers: x.nums.slice(0, 5), extra: x.nums[5] })));

// ----------------------------------------------------------------------------- CATÁLOGO
// Jogos "ny": arquivo no formato original do data.ny.gov (o app que já está na loja lê esse formato).
const t00 = (d) => `${d}T00:00:00.000`;
const JOGOS = [
  { id: 'mega_millions', nome: 'Mega Millions', estado: 'US', ny: ny('5xaw-6ayf'), completo: completoNY('5xaw-6ayf'), bola: 25, desde: '2017-10-31', n: 5, max: 70,
    recentes: async () => {
      const d = (await dadosMegaMillions()).Drawing;
      return [{ draw_date: t00(d.PlayDate.slice(0, 10)), winning_numbers: [d.N1, d.N2, d.N3, d.N4, d.N5].map(dois).join(' '), mega_ball: dois(d.MBall) }];
    },
    premio: async () => { const v = (await dadosMegaMillions()).Jackpot.NextPrizePool; return v >= 20e6 ? dinheiro(v) : null; } },
  { id: 'powerball', nome: 'Powerball', estado: 'US', ny: ny('d6yy-54nr'), completo: completoNY('d6yy-54nr'), bola: 26, desde: '2015-10-07', n: 5, max: 69,
    recentes: recentesPowerball('powerball', (s) => ({ draw_date: t00(s.data), winning_numbers: s.nums.map(dois).join(' ') })),
    premio: async () => jackpotPowerballCom(await baixar('https://www.powerball.com/'), 10e6) },
  // Dataset próprio desde 22/02/2026. O antigo (kwxv-fwze) é do Cash4Life, encerrado em 21/02/2026.
  { id: 'millionaire_for_life', nome: 'Millionaire for Life', estado: 'US', ny: ny('a4w9-a3tp'), completo: completoNY('a4w9-a3tp'), bola: 5, n: 5, max: 58, fixo: '$1M/Year for Life',
    recentes: recentesPowerball('millionaire-for-life', (s) => ({ draw_date: t00(s.data), winning_numbers: s.nums.slice(0, 5).map(dois).join(' '), mill_ball: String(s.nums[5]) })) },
  { id: 'take5', nome: 'Take 5', estado: 'NY', ny: ny('dg63-4siq'), completo: completoNY('dg63-4siq'), n: 5, max: 39, fixo: 'Pari-Mutuel' },
  { id: 'ny_lotto', nome: 'NY Lotto', estado: 'NY', ny: ny('6nbc-h7bj'), completo: completoNY('6nbc-h7bj'), n: 6, max: 59, premio: deLotteryUsa('new-york/lotto', 1e6) },
  { id: 'pick_10', nome: 'Pick 10', estado: 'NY', ny: ny('bycu-cw7c'), completo: completoNY('bycu-cw7c'), n: 20, max: 80, fixo: '$500,000' },
  { id: 'numbers', nome: 'Numbers', estado: 'NY', ny: ny('hsys-3def'), completo: completoNY('hsys-3def'), n: 3, pick: true, fixo: '$500 Max' },
  { id: 'win_4', nome: 'Win 4', estado: 'NY', ny: ny('hsys-3def'), completo: completoNY('hsys-3def'), n: 4, pick: true, fixo: '$5,000 Max' },

  // ---- multiestadual ----
  { id: 'lotto_america', nome: 'Lotto America', estado: 'US', n: 5, max: 52, extra: 10, completo: completoLottoAmerica,
    buscar: async (atual) => {
      const linhas = [];
      let erro;
      if (atual.length < 40) {
        try { linhas.push(...lerDakotaDoNorte(await baixar('https://lottery.nd.gov/public/games/LottoAmericaWinningNumbersCurrentYear'))); } catch (e) { erro = e; }
      }
      try {
        const h = await baixar('https://www.powerball.com/previous-results?gc=lotto-america');
        linhas.push(...lerPowerballCom(h, 'lotto-america', 6).map((s) => ({ date: s.data, numbers: s.nums.slice(0, 5), extra: s.nums[5] })));
      } catch (e) { erro = e; }
      if (!linhas.length) throw erro || new Error('sem sorteios');
      return linhas;
    },
    premio: async () => jackpotPowerballCom(await baixar('https://www.powerball.com/lotto-america'), 1e6) },

  // ---- Califórnia ----
  { id: 'ca_superlotto', nome: 'SuperLotto Plus', estado: 'CA', n: 5, max: 47, extra: 27, buscar: california(8), premioDaBusca: 1e6 },
  { id: 'ca_fantasy5', nome: 'Fantasy 5 (CA)', estado: 'CA', n: 5, max: 39, buscar: california(10), premioDaBusca: 1000 },
  { id: 'ca_daily3', nome: 'Daily 3 (CA)', estado: 'CA', n: 3, pick: true, duplo: true, buscar: california(9), fixo: '~$500' },
  { id: 'ca_daily4', nome: 'Daily 4 (CA)', estado: 'CA', n: 4, pick: true, buscar: california(14), fixo: '~$5,000' },

  // ---- Texas (matriz atual: Lotto Texas 6/54 desde 26/04/2006; Cash Five 5/35 desde 24/09/2018) ----
  { id: 'tx_lotto', nome: 'Lotto Texas', estado: 'TX', n: 6, max: 54, buscar: texas('Lotto_Texas/Winning_Numbers/lottotexas', 6, false, '2006-04-26'), completo: async () => inteiro(await texas('Lotto_Texas/Winning_Numbers/lottotexas', 6, false, '2006-04-26')()), premio: deLotteryUsa('texas/lotto-texas', 1e6) },
  { id: 'tx_two_step', nome: 'Texas Two Step', estado: 'TX', n: 4, max: 35, extra: 35, buscar: texas('Texas_Two_Step/Winning_Numbers/texastwostep', 4, true, '2001-05-01'), completo: async () => inteiro(await texas('Texas_Two_Step/Winning_Numbers/texastwostep', 4, true, '2001-05-01')()), premio: deLotteryUsa('texas/texas-two-step', 1e5) },
  { id: 'tx_cash5', nome: 'Cash Five (TX)', estado: 'TX', n: 5, max: 35, buscar: texas('Cash_Five/Winning_Numbers/cashfive', 5, false, '2018-09-24'), completo: async () => inteiro(await texas('Cash_Five/Winning_Numbers/cashfive', 5, false, '2018-09-24')()), fixo: '$25,000' },

  // ---- Massachusetts (Megabucks 6/44 desde 2023) ----
  { id: 'ma_megabucks', nome: 'Megabucks (MA)', estado: 'MA', n: 6, max: 44, buscar: massachusetts('megabucks', '2024-01-01'), completo: completoMA('megabucks', '2024-01-01'), premio: deLotteryUsa('massachusetts/megabucks', 4e5) },
  { id: 'ma_mass_cash', nome: 'Mass Cash', estado: 'MA', n: 5, max: 35, duplo: true, doisDesde: '2025-07-20', buscar: massachusetts('mass_cash', '2024-10-01'), completo: completoMA('mass_cash', '2011-07-17'), fixo: '$100,000' },

  // ---- Nova Jersey (Pick-6 6/46 desde 07/04/2022) ----
  { id: 'nj_pick6', nome: 'Pick-6 (NJ)', estado: 'NJ', n: 6, max: 46, desde: '2022-04-07', buscar: novaJersey('Pick 6', 6, false), completo: completoNJ('Pick 6', 6, false, '2022-04-07'), premio: premioNJ('Pick 6', 1e6) },
  { id: 'nj_cash5', nome: 'Jersey Cash 5', estado: 'NJ', n: 5, max: 45, buscar: novaJersey('Cash 5', 5, false), completo: completoNJ('Cash 5', 5, false, '2021-01-01'), premio: premioNJ('Cash 5', 5e4) },
  { id: 'nj_pick3', nome: 'Pick-3 (NJ)', estado: 'NJ', n: 3, pick: true, buscar: novaJersey('Pick 3', 3, true), completo: completoNJ('Pick 3', 3, true, '2016-01-01'), fixo: '$500' },
  { id: 'nj_pick4', nome: 'Pick-4 (NJ)', estado: 'NJ', n: 4, pick: true, buscar: novaJersey('Pick 4', 4, true), completo: completoNJ('Pick 4', 4, true, '2016-01-01'), fixo: '$5,000' },
];

// ----------------------------------------------------------------------------- validação e junção
/** Devolve o sorteio pronto para gravar, ou null se algo não bate com as regras do jogo. */
function normalizar(g, l) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(l.date || '') || l.date > new Date(Date.now() + 864e5).toISOString().slice(0, 10)) return null;
  if (g.desde && l.date < g.desde) return null;
  const n = l.numbers;
  if (!Array.isArray(n) || n.length !== g.n) return null;
  const [min, max] = g.pick ? [0, 9] : [1, g.max];
  if (!n.every((x) => Number.isInteger(x) && x >= min && x <= max)) return null;
  if (!g.pick && new Set(n).size !== n.length) return null;
  const maxExtra = g.extra || g.bola;
  if (maxExtra && !(Number.isInteger(l.extra) && l.extra >= 1 && l.extra <= maxExtra)) return null;
  const nums = g.pick ? n.map(String) : [...n].sort((a, b) => a - b).map(dois);
  return { date: l.date, numbers: nums, ...(maxExtra ? { extra: dois(l.extra) } : {}), ...(l.session ? { session: l.session } : {}) };
}

const chave = (l) => `${l.date}|${l.session === 'midday' ? 0 : 1}`;
function juntar(atual, novas, limite = MAX_SORTEIOS) {
  const m = new Map(atual.map((l) => [chave(l), l]));
  for (const l of novas) m.set(chave(l), l);
  return [...m.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).map((e) => e[1]).slice(0, limite);
}

/** Linhas do data.ny.gov: confere o formato e acrescenta sorteios mais novos vindos do site do jogo. */
function juntarNY(g, linhas, recentes) {
  const campo = { numbers: 'evening_daily', win_4: 'evening_win_4', take5: 'evening_winning_numbers' }[g.id] || 'winning_numbers';
  const campoDia = { numbers: 'midday_daily', win_4: 'midday_win_4', take5: 'midday_winning_numbers' }[g.id];
  const conta = (v) => (g.pick ? String(v).trim().length : String(v).trim().split(/\s+/).length);
  // Powerball traz a bola extra como 6º número; hoje de tarde só existe o sorteio do meio-dia.
  const ok = (d) => d && d.draw_date && [campo, campoDia].some((c) => c && d[c] && [g.n, g.n + 1].includes(conta(d[c])));
  // O data.ny.gov às vezes corta os zeros da frente ("459" é 0-4-5-9): completa antes de validar.
  if (g.pick) linhas = linhas.map((d) => {
    const c = { ...d };
    for (const k of [campo, campoDia]) if (/^\d+$/.test(String(c[k] ?? '').trim())) c[k] = String(c[k]).trim().padStart(g.n, '0');
    return c;
  });
  const boas = linhas.filter(ok);
  const dias = new Set(boas.map((d) => d.draw_date.slice(0, 10)));
  const novas = (recentes || []).filter((d) => ok(d) && !dias.has(d.draw_date.slice(0, 10)) && d.draw_date > (boas[0] || { draw_date: '' }).draw_date);
  return [...novas, ...boas].sort((a, b) => (a.draw_date < b.draw_date ? 1 : -1));
}

/** Último sorteio no formato do latest_all.json. */
function resumo(g, hist) {
  const u = hist[0];
  if (!g.ny) return { date: t00(u.date), numbers: u.numbers, extra: u.extra || null, session: u.session || null };
  let nums, extra = null;
  if (g.id === 'numbers') nums = (u.evening_daily || u.midday_daily || '').split('');
  else if (g.id === 'win_4') nums = (u.evening_win_4 || u.midday_win_4 || '').split('');
  else nums = (u.evening_winning_numbers || u.winning_numbers || u.midday_winning_numbers || '').trim().split(/\s+/);
  if (g.id === 'powerball' && nums.length === 6) extra = nums.pop();
  extra = extra || u.mega_ball || u.mill_ball || u.bonus || null;
  return { date: u.draw_date, numbers: nums, extra: extra === null ? null : String(extra).padStart(2, '0'), session: null };
}

// ----------------------------------------------------------------------------- execução
const lerJson = async (arq, padrao) => { try { return JSON.parse(await fs.readFile(arq, 'utf8')); } catch { return padrao; } };

async function processar(g, premioAntigo) {
  const arq = path.join(PASTA, g.id, 'history.json');
  const antes = await lerJson(arq, []);
  let hist = antes, erro = null, linhas = [];
  try {
    if (g.ny) {
      const brutas = await g.ny();
      let recentes = [];
      if (g.recentes) { try { recentes = await g.recentes(); } catch (e) { console.log(`   ⚠️ recentes: ${e.message}`); } }
      hist = juntarNY(g, Array.isArray(brutas) ? brutas : [], recentes);
    } else {
      linhas = await g.buscar(antes);
      const comSessao = g.duplo ? rotularSessoes(linhas, { doisDesde: g.doisDesde }) : linhas;
      hist = juntar(antes, comSessao.map((l) => normalizar(g, l)).filter(Boolean));
    }
    if (!hist.length) throw new Error('nenhum sorteio válido');
    await fs.mkdir(path.dirname(arq), { recursive: true });
    await fs.writeFile(arq, JSON.stringify(hist, null, g.ny ? 2 : 0));
  } catch (e) {
    erro = e.message;
    hist = antes;
  }

  let premio = g.fixo || null;
  if (!premio) {
    try {
      premio = g.premioDaBusca ? (linhas.proximoPremio >= g.premioDaBusca ? dinheiro(linhas.proximoPremio) : null) : await g.premio();
    } catch (e) { console.log(`   ⚠️ prêmio: ${e.message}`); }
    premio = premio || premioAntigo || 'TBA'; // "TBA" o app mostra como "—"
  }
  return { hist, erro, premio };
}

/** Só aproveita o prêmio salvo se for UM valor bem formado (o arquivo antigo tinha "$89 Million$37.6 Million"). */
/**
 * completo.json, uma linha por sorteio: ["2026-12-23","04 08 36 38 58","01"] (+ "m" se for o do meio-dia).
 * `cheio` = a carga inicial terminou; enquanto não terminar, cada execução tenta de novo.
 */
function empacotar(g, linhas, cheio) {
  const corpo = linhas.map((l) => JSON.stringify([l.date, l.numbers.join(g.pick ? '' : ' '), l.extra || null, ...(l.session === 'midday' ? ['m'] : [])]));
  return `{"v":1,"id":"${g.id}","cheio":${cheio},"sorteios":[\n${corpo.join(',\n')}\n]}\n`;
}
function desempacotar(g, j) {
  return (j.sorteios || []).map(([date, n, extra, m]) => ({ date, numbers: n.split(g.pick ? '' : ' '), ...(extra ? { extra } : {}), ...(m ? { session: 'midday' } : {}) }));
}

async function atualizarCompleto(g, hist) {
  const arq = path.join(PASTA, g.id, 'completo.json');
  const antigo = await lerJson(arq, { cheio: !g.completo, sorteios: [] });
  let cheio = antigo.cheio === true, linhas = desempacotar(g, antigo), aviso = null;
  if (!cheio) {
    try {
      const c = await g.completo(g);
      const l = g.duplo ? rotularSessoes(c.linhas, { doisDesde: g.doisDesde }) : c.linhas;
      linhas = juntar(linhas, l.map((x) => normalizar(g, x)).filter(Boolean), Infinity);
      cheio = c.falhas === 0 && linhas.length > 0;
      if (c.falhas) aviso = `histórico completo: ${c.falhas} janela(s) sem resposta`;
    } catch (e) { aviso = `histórico completo: ${e.message}`; }
  }
  const recentes = g.ny ? linhasNY(g, hist).map((x) => normalizar(g, x)).filter(Boolean) : hist;
  linhas = juntar(linhas, recentes, Infinity);
  if (linhas.length) await fs.writeFile(arq, empacotar(g, linhas, cheio));
  // os últimos sorteios num arquivo pequeno: é só isto que o app baixa no dia a dia (o resto vem dentro dele)
  if (linhas.length) await fs.writeFile(path.join(PASTA, g.id, 'recentes.json'), empacotar(g, linhas.slice(0, RECENTES), cheio));
  return { total: linhas.length, desde: linhas.length ? linhas[linhas.length - 1].date : null, cheio, aviso };
}

const premioValido = (v) => (typeof v === 'string' && /^\$[\d.,]+( (Million|Billion))?$/.test(v) ? v : null);

async function main() {
  await fs.mkdir(PASTA, { recursive: true });
  const antigo = await lerJson(path.join(PASTA, 'latest_all.json'), { games: [] });
  const premios = Object.fromEntries((antigo.games || []).map((x) => [x.id, premioValido(x.jackpot)]));
  const games = [], status = {};
  for (const g of JOGOS) {
    const { hist, erro, premio } = await processar(g, premios[g.id]);
    if (hist.length) games.push({ id: g.id, name: g.nome, state: g.estado, ...resumo(g, hist), jackpot: premio });
    let completo = null;
    if (hist.length) { try { completo = await atualizarCompleto(g, hist); } catch (e) { completo = { aviso: e.message }; } }
    const ultimo = hist.length ? (hist[0].date || hist[0].draw_date).slice(0, 10) : null;
    status[g.id] = { ultimo, sorteios: hist.length, erro, completo };
    console.log(`${erro ? '❌' : '✅'} ${g.nome}: ${hist.length} sorteios, último ${ultimo}, prêmio ${premio}${completo ? `, completo: ${completo.total} desde ${completo.desde}${completo.aviso ? ` (${completo.aviso})` : ''}` : ''}${erro ? ` — ${erro}` : ''}`);
    await espera(400);
  }
  const agora = new Date().toISOString();
  await fs.writeFile(path.join(PASTA, 'latest_all.json'), JSON.stringify({ updated_at: agora, games }, null, 2));
  await fs.writeFile(path.join(PASTA, 'status.json'), JSON.stringify({ updated_at: agora, games: status }, null, 2));
}

module.exports = { JOGOS, textoDe, dinheiro, jackpotPowerballCom, jackpotLotteryUsa, lerPowerballCom, lerDakotaDoNorte, lerTexas, lerCalifornia, lerMassachusetts, lerNovaJersey, rotularSessoes, normalizar, juntar, juntarNY, linhasNY, empacotar, desempacotar, atualizarCompleto, resumo, premioValido, dataET };
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
