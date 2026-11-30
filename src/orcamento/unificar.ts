import type { ItemOrcamentoDto, SalvarOrcamentoDto } from './dto/orcamento.dto';

/**
 * Unificar orçamentos do mesmo cliente num orçamento novo (botão Unificar).
 * Funções puras: quem chama lê os orçamentos (OrcamentoService.obter) e grava o novo (criar).
 */

type Num = number | { toString(): string } | null | undefined;

interface ItemOrigem {
  pro_codigo: number;
  descricao?: string | null;
  quantidade: Num;
  preco_unit: Num;
  desc_pct: Num;
  preco_base?: Num;
  desc_base_pct?: Num;
  observacao?: string | null;
  qtd_encomenda?: Num;
  fora_promocao?: boolean | null;
  substituto_de?: number | null;
}

export interface OrcamentoOrigem {
  id: string;
  cli_codigo: number;
  rep_codigo: number | null;
  status: string;
  celta_orcamento?: number | null;
  created_at: Date | string;
  observacao?: string | null;
  cp_codigo?: number | null;
  fp_codigo?: string | null;
  presencial?: boolean | null;
  meia_nota?: boolean | null;
  itens: ItemOrigem[];
}

/** Status que ainda podem ser unificados (orçamento vivo, sem desfecho). */
const STATUS_UNIFICAVEIS = ['RASCUNHO', 'ENVIADO', 'ADIADO'];
/** Teto de itens do SalvarOrcamentoDto (ArrayMaxSize). */
const MAX_ITENS = 200;
/** Limite da observação do SalvarOrcamentoDto (MaxLength). */
const MAX_OBSERVACAO = 2000;

const num = (v: Num) => (v == null ? undefined : Number(v));

/** Motivo de recusa da unificação, ou null quando pode unificar. Gestão unifica de qualquer vendedor; vendedor só os seus. */
export function erroUnificar(orcs: OrcamentoOrigem[], quem: { gestao: boolean; rep: number | null }): string | null {
  if (new Set(orcs.map((o) => o.id)).size < 2) return 'Escolha ao menos 2 orçamentos para unificar.';
  if (new Set(orcs.map((o) => o.cli_codigo)).size > 1) return 'Só dá para unificar orçamentos do mesmo cliente.';
  if (orcs.some((o) => !STATUS_UNIFICAVEIS.includes(o.status))) return 'Só dá para unificar orçamentos em rascunho, enviados ou adiados.';
  if (orcs.some((o) => o.celta_orcamento != null)) return 'Orçamento já importado no Celta não pode ser unificado.';
  if (!quem.gestao && orcs.some((o) => o.rep_codigo !== quem.rep)) return 'Você só pode unificar os seus orçamentos.';
  if (new Set(orcs.flatMap((o) => o.itens.map((i) => i.pro_codigo))).size > MAX_ITENS) return `O orçamento unificado passaria de ${MAX_ITENS} produtos.`;
  return null;
}

/**
 * Monta o orçamento novo: uma linha por produto com quantidade e preço do orçamento mais recente
 * (não soma), na posição em que o produto apareceu primeiro. O pedido de ajuste de bolsa não passa:
 * o ajuste recomeça no orçamento novo.
 */
export function montarUnificado(orcs: OrcamentoOrigem[]) {
  const ordem = [...orcs].sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
  const recente = ordem[ordem.length - 1];
  const itens = new Map<number, ItemOrcamentoDto>();
  const vezes = new Map<number, { descricao: string | null; n: number }>();
  for (const o of ordem) {
    for (const i of o.itens) {
      itens.set(i.pro_codigo, {
        pro_codigo: i.pro_codigo,
        quantidade: Number(i.quantidade),
        preco_unit: num(i.preco_unit),
        desc_pct: num(i.desc_pct),
        preco_base: num(i.preco_base),
        desc_base_pct: num(i.desc_base_pct),
        observacao: i.observacao ?? undefined,
        qtd_encomenda: num(i.qtd_encomenda),
        fora_promocao: i.fora_promocao ?? undefined,
        substituto_de: i.substituto_de ?? undefined,
      });
    }
    // conta o produto uma vez por orçamento, mesmo repetido dentro dele
    for (const pro of new Set(o.itens.map((i) => i.pro_codigo))) {
      const d = o.itens.find((i) => i.pro_codigo === pro)?.descricao ?? null;
      const v = vezes.get(pro);
      vezes.set(pro, { descricao: d ?? v?.descricao ?? null, n: (v?.n ?? 0) + 1 });
    }
  }
  const observacao = ordem
    .map((o) => o.observacao?.trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, MAX_OBSERVACAO);
  const cabecalho: Omit<SalvarOrcamentoDto, 'rep_codigo' | 'itens'> = {
    cli_codigo: recente.cli_codigo,
    cp_codigo: recente.cp_codigo ?? undefined,
    fp_codigo: recente.fp_codigo ?? undefined,
    presencial: recente.presencial ?? undefined,
    meia_nota: recente.meia_nota ?? undefined,
    observacao: observacao || undefined,
  };
  const repetidos = [...vezes].filter(([, v]) => v.n >= 2).map(([pro_codigo, v]) => ({ pro_codigo, descricao: v.descricao }));
  return { cabecalho, itens: [...itens.values()], repetidos };
}
