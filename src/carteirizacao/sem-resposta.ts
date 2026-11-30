import { hojeYmd, inicioDia, somarDias } from './supervisao.indicadores';
import { sinalDeContato } from './retorno-venda-perdida';

/**
 * Motivo "Sem resposta" (SEM_RESPOSTA): o cliente não respondeu ao orçamento. Só pode ser
 * apontado pelo vendedor depois do prazo, contado em dias de Cuiabá a partir do envio
 * (editor) ou da emissão (fila; o Celta não tem data de envio). Nada marca sozinho.
 * O apontamento gera, na leitura da fila, uma sugestão de contato de D+7 até D+7+15 dias.
 */

// Local, como em retorno-venda-perdida.service.ts: sem import de serviço, sem ciclo de DI.
const envNum = (nome: string, padrao: number): number => {
  const n = Number(process.env[nome]);
  return Number.isFinite(n) && n > 0 ? n : padrao;
};

export const cfgSemResposta = () => ({
  prazoDias: envNum('SEM_RESPOSTA_PRAZO_DIAS', 3),
  sugestaoDias: envNum('SEM_RESPOSTA_SUGESTAO_DIAS', 7),
  sugestaoValidadeDias: envNum('SEM_RESPOSTA_SUGESTAO_VALIDADE_DIAS', 15),
});

/** Primeiro dia (aaaa-mm-dd) em que o motivo pode ser apontado. */
export const liberaSemRespostaEm = (baseYmd: string, prazoDias: number): string => somarDias(baseYmd, prazoDias);

export const podeSemResposta = (baseYmd: string, hojeYmd: string, prazoDias: number): boolean =>
  hojeYmd >= liberaSemRespostaEm(baseYmd, prazoDias);

/** Mensagem da recusa; `desde` = "envio" (editor) ou "emissão" (fila). */
export const msgSemResposta = (baseYmd: string, prazoDias: number, desde: string): string => {
  const [, m, d] = liberaSemRespostaEm(baseYmd, prazoDias).split('-');
  return `Sem resposta só vale a partir de ${prazoDias} dias do ${desde} do orçamento (libera em ${d}/${m}).`;
};

/** Orçamento apontado como "Sem resposta" (editor ou fila); `orcamento` = chave do funil (Celta +, intranet −). */
export interface ApontamentoSemResposta {
  orcamento: number;
  origem: 'CELTA' | 'INTRANET';
  numero: number;
  intranet_id: string | null;
  total: number;
  apontado_em: Date;
  cli_codigo: number;
  cli_nome: string | null;
  rep_codigo: number | null;
  rep_nome: string | null;
}

export interface SugestaoSemResposta extends Omit<ApontamentoSemResposta, 'apontado_em'> {
  apontado_em: string;
  fone: string | null;
}

type ClienteSinal = {
  data_ult_compra: Date | null;
  ult_orcamento: Date | null;
  fone: string | null;
  cli_nome: string | null;
  rep_codigo: number | null;
  rep_nome?: string | null;
};

/**
 * Sugestões de contato do "Sem resposta", calculadas na leitura (nada é gravado, nada
 * entra em ven_fila_tarefa: fora do prêmio do supervisor e da escalada). Aparece do dia
 * D+sugestaoDias até D+sugestaoDias+validade (D = dia do apontamento, Cuiabá) e some
 * quando o cliente compra ou tem orçamento novo depois do apontamento, ou quando o
 * vendedor manda mensagem a partir do dia da sugestão. Mais antigo primeiro.
 * Apontamento sem vendedor fica com o da carteira.
 */
// ponytail: sem estado guardado — a gestão não mede se o contato foi feito. Quando pedirem
// esse indicador, a sugestão vira tabela (uma linha por orçamento), no molde de ven_venda_perdida_retorno.
export function sugestoes(
  apontamentos: ApontamentoSemResposta[],
  clientes: Map<number, ClienteSinal>,
  mensagens: Map<number, Date>,
  agora: Date,
  cfg: { sugestaoDias: number; sugestaoValidadeDias: number },
): SugestaoSemResposta[] {
  const hoje = hojeYmd(agora);
  return apontamentos
    .filter((a) => {
      const de = somarDias(hojeYmd(a.apontado_em), cfg.sugestaoDias);
      if (hoje < de || hoje >= somarDias(de, cfg.sugestaoValidadeDias)) return false;
      const cli = clientes.get(a.cli_codigo);
      if (sinalDeContato(a.apontado_em, { data_ult_compra: cli?.data_ult_compra, ult_orcamento: cli?.ult_orcamento })) return false;
      const msg = mensagens.get(a.cli_codigo);
      return !(msg && msg.getTime() >= inicioDia(de).getTime());
    })
    .sort((a, b) => a.apontado_em.getTime() - b.apontado_em.getTime())
    .map((a) => {
      const cli = clientes.get(a.cli_codigo);
      const daCarteira = a.rep_codigo == null;
      return {
        ...a,
        apontado_em: a.apontado_em.toISOString(),
        cli_nome: a.cli_nome ?? cli?.cli_nome ?? null,
        fone: cli?.fone ?? null,
        rep_codigo: daCarteira ? (cli?.rep_codigo ?? null) : a.rep_codigo,
        rep_nome: daCarteira ? (cli?.rep_nome ?? null) : a.rep_nome,
      };
    });
}
