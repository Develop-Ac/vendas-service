// Regra da rotina diária que marca orçamento substituído: o mesmo cliente orçou de novo os mesmos produtos
// em até 7 dias, então o anterior sai da fila e da conversão. Função pura; o scheduler só lê e grava.

/** Orçamento visto pela regra. Chave: nº do Celta positivo, nº da intranet negativo. */
export interface OrcRegra {
  chave: number;
  /** Nome do cadastro (maiúsculo) ou, sem nome, o código: dois cadastros com o mesmo nome são o mesmo cliente. */
  pessoa: string | number;
  /** AAAA-MM-DD de Cuiabá. */
  dia: string;
  /** created_at (ms) do orçamento da intranet; null = Celta digitado direto (só tem o dia). */
  instante: number | null;
  produtos: number[];
  /** Pode virar substituído. */
  elegivel: boolean;
  /** Pode ser o posterior: não é RASCUNHO nem CANCELADO. */
  substitui: boolean;
}

const JANELA_DIAS = 7;
const DIA_MS = 86_400_000;

// ponytail: no mesmo dia, Celta digitado direto não traz a hora; contra um da intranet não dá para saber
// quem veio antes, então não conta. Se o Celta passar a trazer a hora, comparar por ela.
function depois(a: OrcRegra, b: OrcRegra): boolean {
  if (b.dia !== a.dia) return b.dia > a.dia;
  if (a.instante != null && b.instante != null) return b.instante > a.instante;
  if (a.instante == null && b.instante == null) return b.chave > a.chave;
  return false;
}

/** chave → chave do substituto (o posterior mais próximo que cobre ao menos metade dos produtos). */
export function substituicoes(orcs: OrcRegra[]): Map<number, number> {
  const porPessoa = new Map<string | number, OrcRegra[]>();
  for (const o of orcs) {
    const g = porPessoa.get(o.pessoa);
    if (g) g.push(o);
    else porPessoa.set(o.pessoa, [o]);
  }
  const res = new Map<number, number>();
  for (const grupo of porPessoa.values()) {
    for (const a of grupo) {
      if (!a.elegivel || a.produtos.length === 0) continue;
      const meus = new Set(a.produtos);
      const limite = Date.parse(a.dia) + JANELA_DIAS * DIA_MS;
      let melhor: OrcRegra | null = null;
      for (const b of grupo) {
        if (b === a || !b.substitui || !depois(a, b) || Date.parse(b.dia) > limite) continue;
        const comuns = new Set(b.produtos.filter((p) => meus.has(p))).size;
        if (2 * comuns < meus.size) continue;
        if (!melhor || depois(b, melhor)) melhor = b;
      }
      if (melhor) res.set(a.chave, melhor.chave);
    }
  }
  return res;
}

/**
 * Diferença entre a regra e as marcas gravadas. Marca do BOTAO nunca é tocada; marca da ROTINA cuja chave está
 * no universo lido e que a regra não aponta mais (ou aponta outro substituto) é desfeita e, se for o caso, refeita.
 */
export function reconciliar(
  regra: Map<number, number>,
  marcas: Array<{ orcamento: number; substituto: number; origem: string }>,
  universo: Set<number>,
): { marcar: Array<[number, number]>; desfazer: number[] } {
  const marcadas = new Set<number>();
  const desfazer: number[] = [];
  for (const m of marcas) {
    if (m.origem === 'ROTINA' && universo.has(m.orcamento) && regra.get(m.orcamento) !== m.substituto) {
      desfazer.push(m.orcamento);
    } else {
      marcadas.add(m.orcamento);
    }
  }
  const marcar = [...regra].filter(([chave]) => !marcadas.has(chave));
  return { marcar, desfazer };
}
