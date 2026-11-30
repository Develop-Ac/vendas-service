import type { NivelWhatsapp } from './evidencia-whatsapp';
import { somarDias } from './supervisao.indicadores';

/**
 * Perfil do cliente pelos desfechos dos orçamentos (só para a gestão): quantas negociações viraram nota,
 * quanto do valor cotado foi faturado, por que as outras se perderam e como o cliente se comporta em cada
 * grupo de produto. Regra pura; quem lê ERP, BI e Postgres e grava a linha é o perfil-cliente.service.
 * Todas as datas são aaaa-mm-dd de Cuiabá.
 */

/** Cortes do perfil, num lugar só. Cada um aceita env `PERFIL_<NOME>` (ex.: PERFIL_JANELA_DIAS), lida uma vez. */
const PADRAO = {
  /** Negociações dos últimos N dias. */
  janelaDias: 90,
  /** Nota do cliente até N dias depois do orçamento conta como venda dele. */
  vendaDias: 7,
  /** Rótulo só com N ou mais negociações. */
  minNegociacoes: 5,
  /** SO_COTA: menos de N% das negociações fechadas. */
  soCotaPct: 10,
  /** NAO_RESPONDE: N% ou mais das não ganhas com "Sem resposta"... */
  naoRespondePct: 30,
  /** ...e no mínimo N delas. */
  naoRespondeMin: 3,
  /** COMPRA_POUCO: fecha, mas menos de N% do valor cotado vira nota. */
  compraPoucoValorPct: 10,
  /** COTA_E_PERDE: N ou mais itens cotados no grupo... */
  grupoMinItens: 3,
  /** ...e menos de N% deles vendidos. */
  grupoVendidoPct: 20,
  /** COMPRA: nota do grupo nos últimos N meses. */
  grupoCompraMeses: 6,
  /** NUNCA_COTOU só vale para os N grupos que mais vendem no atacado. */
  gruposTop: 15,
};

export type CortesPerfil = typeof PADRAO;

const envCorte = (chave: string, padrao: number): number => {
  const n = Number(process.env['PERFIL_' + chave.replace(/[A-Z]/g, '_$&').toUpperCase()]);
  return Number.isFinite(n) && n > 0 ? n : padrao;
};

export const CORTES_PERFIL: CortesPerfil = Object.fromEntries(
  Object.entries(PADRAO).map(([k, v]) => [k, envCorte(k, v)]),
) as CortesPerfil;

export type RotuloPerfil = 'SO_COTA' | 'NAO_RESPONDE' | 'COMPRA_POUCO';
export type SituacaoGrupo = 'COMPRA' | 'COTA_E_PERDE' | 'NUNCA_COTOU';

/** Vendas do cliente (notas do atacado, sem devolução): produto → dias em que saiu em nota. */
export type VendasCliente = Map<number, string[]>;

export interface ItemCotado {
  pro_codigo: number;
  /** Valor cotado da linha. */
  total: number;
}

/** Negociação = orçamento não substituído. Chave do funil: Celta +, intranet −. */
export interface NegociacaoPerfil {
  orcamento: number;
  origem: 'CELTA' | 'INTRANET';
  numero: number;
  /** Emissão deste orçamento (o último da cadeia de substituídos). */
  emissao: string;
  /** Menor emissão da cadeia de substituídos que terminou neste orçamento. */
  primeiro_dia: string;
  total: number;
  /** Virou nota pelo número: Celta com `nota`, intranet com status FECHADO. */
  nota: boolean;
  itens: ItemCotado[];
  /** Motivo apontado (editor ou fila); null = sem apontamento. */
  motivo: string | null;
  /** Conversa do WhatsApp nos dias depois do orçamento. */
  whatsapp: NivelWhatsapp;
}

export interface GrupoPerfil {
  grupo: string;
  situacao: SituacaoGrupo;
  itens_cotados: number;
  itens_vendidos: number;
  valor_perdido: number;
  motivo_frequente: string | null;
}

export interface PerfilCalculado {
  negociacoes: number;
  ganhas: number;
  valor_cotado: number;
  valor_fechado: number;
  rotulo: RotuloPerfil | null;
  motivos: Record<string, number>;
  whatsapp: Record<NivelWhatsapp, number>;
  nao_ganhas: Array<{
    orcamento: number;
    origem: 'CELTA' | 'INTRANET';
    numero: number;
    emissao: string;
    total: number;
    motivo: string | null;
    whatsapp: NivelWhatsapp;
  }>;
  grupos: GrupoPerfil[];
}

const centavos = (v: number) => Math.round(v * 100) / 100;

/** O produto saiu em nota do cliente entre `deYmd` e `ateYmd` (inclusive). */
export function itemVendido(vendas: VendasCliente, pro_codigo: number, deYmd: string, ateYmd: string): boolean {
  return (vendas.get(pro_codigo) ?? []).some((d) => d >= deYmd && d <= ateYmd);
}

/** Ganhou: nota pelo número ou metade ou mais dos produtos cotados em nota do cliente da emissão até +vendaDias. */
export function ganhou(
  neg: Pick<NegociacaoPerfil, 'nota' | 'emissao'>,
  itens: ItemCotado[],
  vendas: VendasCliente,
  cortes: CortesPerfil = CORTES_PERFIL,
): boolean {
  if (neg.nota) return true;
  const produtos = [...new Set(itens.map((i) => i.pro_codigo))];
  if (!produtos.length) return false;
  const ate = somarDias(neg.emissao, cortes.vendaDias);
  const vendidos = produtos.filter((p) => itemVendido(vendas, p, neg.emissao, ate)).length;
  return 2 * vendidos >= produtos.length;
}

/** Valor cotado dos itens que saíram em nota entre o primeiro orçamento da negociação e vendaDias depois do último. */
export function valorFechado(
  itens: ItemCotado[],
  vendas: VendasCliente,
  primeiroDia: string,
  ultimoDia: string,
  cortes: CortesPerfil = CORTES_PERFIL,
): number {
  const ate = somarDias(ultimoDia, cortes.vendaDias);
  return centavos(itens.reduce((s, i) => s + (itemVendido(vendas, i.pro_codigo, primeiroDia, ate) ? i.total : 0), 0));
}

/** Rótulo do cliente, na ordem SO_COTA → NAO_RESPONDE → COMPRA_POUCO; abaixo de minNegociacoes não rotula. */
export function rotulo(
  p: { negociacoes: number; ganhas: number; valor_cotado: number; valor_fechado: number; sem_resposta: number },
  cortes: CortesPerfil = CORTES_PERFIL,
): RotuloPerfil | null {
  if (p.negociacoes < cortes.minNegociacoes) return null;
  if (p.ganhas * 100 < cortes.soCotaPct * p.negociacoes) return 'SO_COTA';
  const naoGanhas = p.negociacoes - p.ganhas;
  if (p.sem_resposta >= cortes.naoRespondeMin && p.sem_resposta * 100 >= cortes.naoRespondePct * naoGanhas) {
    return 'NAO_RESPONDE';
  }
  if (p.valor_cotado > 0 && p.valor_fechado * 100 < cortes.compraPoucoValorPct * p.valor_cotado) return 'COMPRA_POUCO';
  return null;
}

/** Situação do grupo: COMPRA → COTA_E_PERDE → NUNCA_COTOU (só top) → null (não lista). */
export function situacaoGrupo(
  g: { comprou6m: boolean; cotados: number; vendidos: number; top15: boolean },
  cortes: CortesPerfil = CORTES_PERFIL,
): SituacaoGrupo | null {
  if (g.comprou6m) return 'COMPRA';
  if (g.cotados >= cortes.grupoMinItens && g.vendidos * 100 < cortes.grupoVendidoPct * g.cotados) return 'COTA_E_PERDE';
  if (g.top15 && g.cotados === 0) return 'NUNCA_COTOU';
  return null;
}

/** Mesmo dia N meses antes (aaaa-mm-dd). */
export function mesesAntes(ymd: string, meses: number): string {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCMonth(d.getUTCMonth() - meses);
  return d.toISOString().slice(0, 10);
}

/**
 * Perfil de um cliente a partir das negociações da janela. `grupoDe` dá o grupo de cada produto (cotado ou
 * vendido); `topGrupos` são os grupos que mais vendem no atacado; `ate` é o último dia da janela.
 * Item "vendido" no grupo é por item: conta mesmo quando a negociação fechou só com outros itens.
 */
export function montarPerfil(
  negociacoes: NegociacaoPerfil[],
  vendas: VendasCliente,
  grupoDe: Map<number, string>,
  topGrupos: Set<string>,
  ate: string,
  cortes: CortesPerfil = CORTES_PERFIL,
): PerfilCalculado {
  let ganhas = 0;
  let valorCotado = 0;
  let valorFech = 0;
  const motivos: Record<string, number> = {};
  const whatsapp: Record<NivelWhatsapp, number> = { SEM_RETORNO: 0, RESPONDEU_E_PAROU: 0, ULTIMA_DO_CLIENTE: 0, SEM_CONVERSA: 0 };
  const naoGanhas: PerfilCalculado['nao_ganhas'] = [];
  const grupos = new Map<
    string,
    { cotados: Set<number>; vendidos: Set<number>; perdido: number; motivos: Map<string, number> }
  >();

  for (const n of negociacoes) {
    const ganha = ganhou(n, n.itens, vendas, cortes);
    // mesma janela de valorFechado: do primeiro orçamento da cadeia até vendaDias depois do último
    const ateVenda = somarDias(n.emissao, cortes.vendaDias);
    if (ganha) ganhas++;
    else {
      const m = n.motivo ?? 'SEM_APONTAMENTO';
      motivos[m] = (motivos[m] ?? 0) + 1;
      whatsapp[n.whatsapp]++;
      naoGanhas.push({
        orcamento: n.orcamento,
        origem: n.origem,
        numero: n.numero,
        emissao: n.emissao,
        total: n.total,
        motivo: n.motivo,
        whatsapp: n.whatsapp,
      });
    }
    valorFech += valorFechado(n.itens, vendas, n.primeiro_dia, n.emissao, cortes);
    for (const i of n.itens) {
      valorCotado += i.total;
      const vendido = itemVendido(vendas, i.pro_codigo, n.primeiro_dia, ateVenda);
      const nome = grupoDe.get(i.pro_codigo);
      if (!nome) continue;
      let g = grupos.get(nome);
      if (!g) grupos.set(nome, (g = { cotados: new Set(), vendidos: new Set(), perdido: 0, motivos: new Map() }));
      g.cotados.add(i.pro_codigo);
      if (vendido) g.vendidos.add(i.pro_codigo);
      else {
        g.perdido += i.total;
        if (n.motivo) g.motivos.set(n.motivo, (g.motivos.get(n.motivo) ?? 0) + 1);
      }
    }
  }

  const desde6m = mesesAntes(ate, cortes.grupoCompraMeses);
  const comprados = new Set<string>();
  for (const [pro, dias] of vendas) {
    const nome = grupoDe.get(pro);
    if (nome && dias.some((d) => d >= desde6m && d <= ate)) comprados.add(nome);
  }

  const lista: GrupoPerfil[] = [];
  for (const nome of new Set([...grupos.keys(), ...topGrupos])) {
    const g = grupos.get(nome);
    const cotados = g?.cotados.size ?? 0;
    const vendidos = g?.vendidos.size ?? 0;
    const situacao = situacaoGrupo({ comprou6m: comprados.has(nome), cotados, vendidos, top15: topGrupos.has(nome) }, cortes);
    if (!situacao) continue;
    let motivoFrequente: string | null = null;
    for (const [m, q] of g?.motivos ?? []) if (!motivoFrequente || q > g!.motivos.get(motivoFrequente)!) motivoFrequente = m;
    lista.push({
      grupo: nome,
      situacao,
      itens_cotados: cotados,
      itens_vendidos: vendidos,
      valor_perdido: centavos(g?.perdido ?? 0),
      motivo_frequente: motivoFrequente,
    });
  }
  lista.sort((a, b) => b.valor_perdido - a.valor_perdido || a.grupo.localeCompare(b.grupo));

  const valor_cotado = centavos(valorCotado);
  const valor_fechado = centavos(valorFech);
  return {
    negociacoes: negociacoes.length,
    ganhas,
    valor_cotado,
    valor_fechado,
    rotulo: rotulo(
      { negociacoes: negociacoes.length, ganhas, valor_cotado, valor_fechado, sem_resposta: motivos.SEM_RESPOSTA ?? 0 },
      cortes,
    ),
    motivos,
    whatsapp,
    nao_ganhas: naoGanhas,
    grupos: lista,
  };
}
