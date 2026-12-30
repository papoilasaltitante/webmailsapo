'use strict';
// Pesquisa numa pasta inteira, feita pelo webmail.
//
// Nos resultados, o webmail numera as mensagens com ids temporários, que podem passar a apontar
// para outra mensagem quando a pesquisa se repete. Por isso cada resultado fica associado à
// identidade da mensagem (remetente, assunto, data e tamanho) e o id é confirmado antes de agir.
const { SapoError, QUICK_SEARCH } = require('./sapo-client');

const PAGE = 100;

const identity = (m) => JSON.stringify([m.subject, m.from.name, m.from.email, String(m.dateRaw ?? m.date), m.size]);

let nextId = 0;

class Search {
  /** field: 'all' (qualquer texto da mensagem) ou 'people' (remetente ou destinatários) */
  constructor(client, { folder, field, query, order = 'desc', count = PAGE }) {
    Object.assign(this, { client, folder, field, query, order, count });
    this.sources = field === 'people' ? [{ kind: 'from' }, { kind: 'recip' }] : [{ kind: 'all' }];
    this.items = [];          // { id, m, source, rid, matches, gone, body }
    this.status = 'loading';  // loading | ok | error
    this.error = null;
    this.warning = null;
    this.more = false;
  }

  snapshot() {
    const { folder, field, query, status, error, warning, more } = this;
    return { folder, field, query, status, error, warning, more, messages: this.items.filter((i) => !i.gone).map((i) => ({ ...i.m, id: i.id })) };
  }

  static isTemporary(id) { return String(id).startsWith('v'); }

  find(id) { return this.items.find((i) => i.id === id); }

  /** `live`: mensagens já carregadas da pasta; os resultados que lá estão usam o id verdadeiro. */
  async load(live) {
    const liveBy = groupBy(live, identity);
    const seen = new Set();
    const items = [];
    this.more = false;
    for (const source of this.sources) {
      let found;
      try {
        found = await this.#fetch(source);
      } catch (err) {
        // Se só uma das duas pesquisas falhar, mostra a outra e avisa que faltam resultados.
        if (err.code !== 'server' || this.sources.length === 1) throw err;
        source.failed = true;
        continue;
      }
      if (found.total > found.messages.length) this.more = true;
      const same = groupBy(found.messages, identity);
      for (const m of found.messages) {
        const key = identity(m);
        const twins = same.get(key);
        const tag = `${key}#${twins.indexOf(m)}`;
        if (seen.has(tag)) continue;
        seen.add(tag);
        const real = twins.length === 1 && liveBy.get(key)?.length === 1 ? liveBy.get(key)[0] : null;
        items.push({ id: real ? real.id : `v${++nextId}`, m, source, rid: m.id, matches: twins.length, gone: false });
      }
    }
    if (this.sources.every((s) => s.failed)) throw new SapoError('server', 'O SAPO Mail não conseguiu fazer a pesquisa.');
    const failed = this.sources.find((s) => s.failed);
    this.warning = failed && `Faltam resultados: o webmail falhou a procura por ${failed.kind === 'from' ? 'remetente' : 'destinatário'}.`;
    if (this.sources.length > 1) this.#sortByDate(items);
    this.items = items;
    this.status = 'ok';
  }

  async #fetch(source) {
    const opts = { count: this.count, order: this.order };
    let result;
    if (source.kind === 'from') {
      if (source.view) {
        // A pasta virtual perde-se quando a sessão muda; nesse caso cria-se outra.
        result = await this.client.list(source.view, opts).catch((err) => { if (err.code !== 'server') throw err; });
      }
      if (!result) {
        source.view = await this.client.createSenderSearch(this.folder, this.query);
        result = await this.client.list(source.view, opts);
      }
    } else {
      source.view = QUICK_SEARCH;
      result = await this.client.quickSearch(this.folder, source.kind, this.query, opts);
    }
    this.client.lastSearch.set(source.view, source);
    return result;
  }

  #sortByDate(items) {
    const times = new Map(items.map((i) => [i, timestamp(i.m)]));
    if ([...times.values()].some(Number.isNaN)) return;
    items.sort((a, b) => (times.get(b) - times.get(a)) * (this.order === 'asc' ? -1 : 1));
  }

  /** Repete as pesquisas de onde vieram estas mensagens e atualiza os ids temporários. */
  async refresh(items) {
    for (const source of new Set(items.map((i) => i.source))) {
      const found = groupBy((await this.#fetch(source)).messages, identity);
      for (const item of this.items.filter((i) => i.source === source)) {
        const matches = found.get(identity(item.m)) || [];
        item.matches = matches.length;
        item.rid = matches.length === 1 ? matches[0].id : null;
      }
    }
  }

  /** O id temporário ainda é o da última pesquisa feita nesta pasta virtual? */
  isCurrent(item) { return Boolean(item.rid) && this.client.lastSearch.get(item.source.view) === item.source; }

  /** Agrupa por pasta virtual, já com ids confirmados: [[pasta, [ids]], …] */
  targets(items) {
    const out = new Map();
    for (const item of items) {
      if (!item.rid) {
        throw new SapoError('server', item.matches > 1
          ? 'Há várias mensagens iguais a esta. Trate dela na pasta ou no webmail.'
          : 'A mensagem já não está nesta pasta do webmail.');
      }
      out.set(item.source.view, [...(out.get(item.source.view) || []), item.rid]);
    }
    return [...out];
  }
}

function groupBy(list, keyOf) {
  const out = new Map();
  for (const x of list) {
    const k = keyOf(x);
    if (out.has(k)) out.get(k).push(x); else out.set(k, [x]);
  }
  return out;
}

function timestamp(m, now = new Date()) {
  const raw = m.dateRaw;
  if (raw !== null && raw !== '' && Number.isFinite(Number(raw))) return Number(raw) * (Number(raw) < 1e12 ? 1000 : 1);
  const parsed = Date.parse(raw);
  if (!Number.isNaN(parsed)) return parsed;
  const day = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/.exec(m.date);
  if (day) return new Date(Number(day[3]), day[2] - 1, Number(day[1])).getTime();
  const hour = /^(\d{1,2}):(\d{2})/.exec(m.date);
  if (hour) return new Date(now).setHours(Number(hour[1]), Number(hour[2]), 0, 0);
  return NaN;
}

module.exports = { Search, PAGE, timestamp, identity };
